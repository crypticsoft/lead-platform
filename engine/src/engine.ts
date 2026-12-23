import { loadConversion, recordOutcome, recordOutcomeIn, report as conversionReport, type ConvertPayload, type OutcomeInput, type Recorded } from "./pg/conversions.js";
import { eraseLead, exportLeads, expiredLeads, type Erasure } from "./pg/privacy.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { RateLimiter } from "@lead-platform/adapters";
import { HANDOFF_REASONS, STOP_REASONS, type HandoffReason, type StopReason } from "@lead-platform/contracts";
import type { Channel, DeliverCtx, FetchLike, InboundRequest, LeadExport, Outcome } from "@lead-platform/contracts";
import { compileCampaign, consentChannels, slaDueAt, normalizeEmail, normalizePhone, type CompiledCampaign } from "@lead-platform/kernel";
import { apiKeyFrom, authenticate, cloudflareTurnstile, safeEqual, stripAuthFields, type TurnstileVerifier } from "./auth.js";
import { ms, type LoadedConfig } from "./config.js";
import { prepare } from "./intake.js";
import { bindLookups, unrunnableChecks, type Lookups } from "./lookups.js";
import { AdapterRegistry } from "./registry.js";
import { Runner, type Deliverer } from "./runner.js";
import { JobStore, type Job } from "./spool.js";
import { connectPglite, connectPostgres, type Db } from "./pg/db.js";
import { migrate, pendingMigrations } from "./pg/migrations.js";
import { PgRunner } from "./pg/runner.js";
import { chat, chatToken, readChatToken, type ChatLimits } from "./pg/chat.js";
import { evidence, ledger, monitor, type LedgerKey } from "./pg/ops.js";
import { addressHash, commitLead, ensureTenants, timeline } from "./pg/store.js";
import { newerThan, apply as applyProposal, decide as decideProposal, getProposal, listProposals, loadPublished, propose as proposeCampaign, recomputeImpact, type Actor, type ProposalRuntime } from "./pg/proposals.js";
import { book as bookSlot, cancelBooking, listBookings, listSlots, rescheduleBooking, syncCalendar, type BookingRuntime } from "./pg/booking.js";
import { insertEnrollment, listEnrollments, loadSequences, stopEnrollments, type WorkRuntime } from "./pg/enroll.js";
import type { ReplyRuntime } from "./pg/reply.js";
import { activeHandoff, completeLeadTasks, completeTask, conversationOwner, listEscalations, listHandoffs, listTasks, oncallHandoff, openHandoff, releaseHandoff, resolveMember, takeHandoff, type HandoffResult } from "./pg/tasks.js";
import { ensureMessage, handleInboundSms, messageStates, unsubscribeEmail, type EnsureInput, type EnsureResult, type InboundResult, type MessageState, type MessagingRuntime } from "./pg/messaging.js";

export type Logger = (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
export const stdoutLogger: Logger = (level, msg, extra) => process.stdout.write(`${JSON.stringify({ level, time: new Date().toISOString(), msg, ...extra })}\n`);

/** "4500", "$4,500.00" -> cents; anything else is not an amount. */
const toCents = (s: string): number | undefined => (/^\$?(\d{1,3}(,\d{3})+|\d{1,9})(\.\d{1,2})?$/.test(s) ? Math.round(Number(s.replace(/[$,]/g, "")) * 100) : undefined);

/** A CSV file as one object per row, keyed by the header. Quoted fields may hold commas and newlines. */
function csvRows(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...rest] = rows.filter((r) => r.some((x) => x.trim()));
  return rest.map((r) => Object.fromEntries((head ?? []).map((h, i) => [h.replace(/^\uFEFF/, "").trim(), r[i] ?? ""])));
}

/** The suppression channels an address hash covers. */
const addresses = (column: "phone_hash" | "email_hash", hash: string | null) => (hash ? (column === "phone_hash" ? ["sms", "call"] : ["email"]).map((channel) => ({ channel, hash })) : []);

export type Person = { lead: string } | { tenant?: string; phone?: string; email?: string };

export interface EngineOptions {
  registry?: AdapterRegistry;
  /** Engine mode with a database you already hold (tests, embedding). Otherwise `database.url` in the config is used. */
  db?: Db;
  fetch?: FetchLike;
  /** Engine mode: start a delivery pass right after each commit (default). Tests turn it off to drive the runner by hand. */
  nudge?: boolean;
  now?: () => number;
  jitter?: () => number;
  logger?: Logger;
  turnstile?: TurnstileVerifier;
  /** Retry timing overrides, mostly for tests. */
  retryBaseMs?: number;
}

export interface IngestRequest {
  rawBody: string;
  body: unknown;
  headers: Headers;
  ip: string | null;
  dryRun?: boolean;
}
export interface Reply {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface DoctorCheck {
  scope: string;
  probe: string;
  effect: "read" | "write";
  green: boolean;
  skipped?: boolean;
  detail?: string;
}
export interface DoctorReport {
  green: boolean;
  checks: DoctorCheck[];
}

const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers?: Record<string, string>): Reply => ({ status, body: { code, message, ...extra }, ...(headers ? { headers } : {}) });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const REP_TITLE = { call: "Call the new lead", review: "Review the new lead", follow_up: "Follow up with the lead" } as const;
const DEST_META = new Set(["kind", "mode", "requiresConsent", "suppressions", "erasures"]);

/** Relay mode: no database. Intake runs the kernel, deliveries go through the job store (memory or JSONL spool). */
export class Engine {
  readonly registry: AdapterRegistry;
  readonly store: JobStore;
  readonly runner: Runner;
  /** Engine mode only. */
  db?: Db;
  pgRunner?: PgRunner;
  /** Engine mode with `messaging` configured: the send gate and the carrier adapter. */
  messaging?: MessagingRuntime;
  /** Engine mode with `engagement` configured: rep tasks, the SLA ladder, hand-offs and sequences. */
  work?: WorkRuntime;
  /** Engine mode with `booking` configured: calendars, slots and bookings, and the optional outside calendar. */
  booking?: BookingRuntime;
  /** Engine mode with `agent` configured: the SMS reply agent. */
  reply?: ReplyRuntime;
  /** Engine mode: campaign proposals with replay, decided by members and applied as the next live version. */
  proposals?: ProposalRuntime;
  private syncTimer?: ReturnType<typeof setInterval>;
  private purgeTimer?: ReturnType<typeof setInterval>;
  readonly campaigns = new Map<string, CompiledCampaign>();
  draining = false;
  private lookups: Lookups = new Map();
  readonly deliverer: Deliverer;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly fetchImpl: FetchLike;
  private readonly verifyTurnstile: TurnstileVerifier;
  private readonly limiters = new Map<string, RateLimiter>();
  private readonly dedupe = new Map<string, { leadId: string; correlationId: string; at: number }>();
  /** A lead whose sync delivery failed keeps its id on the caller's retry, so downstream keys stay stable. */
  private readonly pending = new Map<string, { leadId: string; delivered: Set<string> }>();
  private readonly idem = new Map<string, { bodyHash: string; reply: Reply }>();
  private readonly idemInflight = new Set<string>();

  private constructor(readonly loaded: LoadedConfig, registry: AdapterRegistry, private readonly o: EngineOptions) {
    const { config, dir } = loaded;
    this.registry = registry;
    this.now = o.now ?? Date.now;
    this.log = o.logger ?? stdoutLogger;
    this.fetchImpl = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.verifyTurnstile = o.turnstile ?? cloudflareTurnstile;
    this.store = new JobStore(config.spool ? resolve(dir, config.spool.path) : undefined);
    this.deliverer = {
      has: (name) => name in config.destinations && !!this.registry.destination(config.destinations[name]!.kind),
      deliver: (name, lead, ctx) => this.deliverTo(name, lead, ctx),
      suppresses: (name) => this.suppresses(name),
      convert: (tenantId, payload, ctx) => this.convert(tenantId, payload, ctx),
      erase: (name, leadId, ctx) => this.registry.destination(config.destinations[name]!.kind)!.erase!({ leadId }, ctx, this.destCfg(name)),
      suppress: (name, s, ctx) => this.registry.destination(config.destinations[name]!.kind)!.suppress!(s, ctx, this.destCfg(name)),
    };
    this.runner = new Runner(this.store, this.deliverer, {
      concurrency: config.delivery.concurrency,
      timeoutMs: ms(config.delivery.timeout),
      now: this.now,
      fetch: this.fetchImpl,
      policy: { maxAttempts: config.delivery.maxAttempts, baseMs: o.retryBaseMs ?? ms(config.delivery.retryBase), capMs: 6 * 3_600_000, maxRetryAfterMs: 24 * 3_600_000 },
      ...(o.jitter ? { jitter: o.jitter } : {}),
      onEvent: (e) => {
        if (e.type === "retry") this.log("warn", "delivery.retry", { leadId: e.job.leadId, destination: e.job.destination, attempt: e.job.attempts, error: e.detail, nextAt: new Date(e.job.nextAt).toISOString() });
        if (e.type === "parked") this.log("error", "dead_letter", { leadId: e.job.leadId, destination: e.job.destination, attempts: e.job.attempts, reason: e.detail });
        if (e.type === "delivered") this.log("info", "delivery.ok", { leadId: e.job.leadId, destination: e.job.destination });
      },
    });
  }

  /** Validates everything that can be known at boot; throws one error listing every problem. */
  static async create(loaded: LoadedConfig, o: EngineOptions = {}): Promise<Engine> {
    const { config, dir } = loaded;
    const registry = o.registry ?? AdapterRegistry.withBuiltins();
    if (config.plugins) {
      const pdir = resolve(dir, config.plugins);
      if (!existsSync(pdir)) throw new Error(`plugins directory not found: ${pdir}`);
      await registry.loadDir(pdir);
    }
    const e = new Engine(loaded, registry, o);
    const bound = bindLookups(config, registry);
    e.lookups = bound.lookups;
    if (config.database || o.db) {
      const url = config.database?.url ?? "";
      e.db = o.db ?? (url.startsWith("pglite://") ? await connectPglite(url === "pglite://memory" ? undefined : resolve(dir, url.slice("pglite://".length))) : await connectPostgres(url));
      await migrate(e.db);
      await ensureTenants(e.db, [...new Set([...Object.values(config.sources).flatMap((s) => (s.tenant ? [s.tenant] : [])), ...Object.values(config.booking?.calendars ?? {}).map((c) => c.tenant)])]);
      e.proposals = {
        live: (id) => e.campaigns.get(id), unrunnable: (c) => unrunnableChecks(c, e.lookups), publish: (c) => void e.campaigns.set(c.config.id, c), now: e.now, defaultWindowDays: 90,
        tenantsOf: (id) => [...new Set(Object.values(config.sources).filter((s) => s.campaign === id && s.tenant).map((s) => s.tenant!))],
      };
      e.pgRunner = new PgRunner(e.db, e.deliverer, {
        concurrency: config.delivery.concurrency, timeoutMs: ms(config.delivery.timeout), now: e.now, fetch: e.fetchImpl,
        policy: { maxAttempts: config.delivery.maxAttempts, baseMs: o.retryBaseMs ?? ms(config.delivery.retryBase), capMs: 6 * 3_600_000, maxRetryAfterMs: 24 * 3_600_000 },
        ...(o.jitter ? { jitter: o.jitter } : {}),
        onEvent: (ev) => e.log(ev.type === "parked" ? "error" : ev.type === "retry" ? "warn" : "info", ev.type === "parked" ? "dead_letter" : ev.type === "retry" ? "delivery.retry" : "delivery.ok", { leadId: ev.leadId, destination: ev.destination, attempts: ev.attempts, ...(ev.detail ? { error: ev.detail } : {}) }),
        messaging: () => e.messaging,
        work: () => e.work,
        reply: () => e.reply,
        onWorkEvent: (ev) => e.log(ev.type === "parked" ? "error" : "info", ev.type === "escalated" || ev.type === "reassigned" ? `sla.${ev.type}` : `sequence.${ev.type}`, { ...ev }),
        onSendEvent: (ev) => e.log(ev.type === "parked" ? "error" : ev.type === "retry" ? "warn" : "info", `message.${ev.type}`, { leadId: ev.leadId, step: ev.step, attempts: ev.attempts, ...(ev.detail ? { detail: ev.detail } : {}) }),
      });
      const m = config.messaging;
      const ma = m ? registry.messagingAdapter(m.adapter) : undefined;
      if (m && ma) {
        e.messaging = {
          cfg: m, adapter: ma, hashSalt: config.server.hashSalt, fetch: e.fetchImpl, now: e.now, timeoutMs: ms(config.delivery.timeout), log: e.log,
          policy: { maxAttempts: config.delivery.maxAttempts, baseMs: o.retryBaseMs ?? ms(config.delivery.retryBase), capMs: 6 * 3_600_000, maxRetryAfterMs: 24 * 3_600_000 },
          jitter: o.jitter ?? Math.random,
          suppresses: (name) => e.deliverer.suppresses!(name),
          ...(o.nudge !== false ? { nudge: () => void e.pgRunner!.tick().catch((err) => e.log("error", "runner.tick", { error: (err as Error).message })) } : {}),
        };
      }
    }
    const problems: string[] = [...bound.problems];
    if (config.engagement && e.db) {
      try {
        const g = config.engagement;
        const sequences = loadSequences(g, dir);
        e.work = { cfg: g, sequences, now: e.now, log: e.log, ...(o.nudge !== false ? { nudge: () => void e.pgRunner!.tick().catch((err) => e.log("error", "runner.tick", { error: (err as Error).message })) } : {}) };
        if (e.messaging) e.messaging.work = e.work;
        for (const [ref, def] of sequences) for (const st of def.steps) if (!(st.template in (config.messaging?.templates ?? {}))) problems.push(`engagement: sequence ${ref} step ${st.id} uses template "${st.template}", which is not in messaging.templates`);
        if (g.nurture && !sequences.has(g.nurture.sequence)) problems.push(`engagement.nurture: unknown sequence "${g.nurture.sequence}" (defined: ${[...sequences.keys()].join(", ") || "none"})`);
      } catch (err) { problems.push(...(err as Error).message.split("\n").map((m) => `engagement: ${m}`)); }
    }
    if (config.booking && e.db) {
      const b = config.booking;
      const adapter = b.adapter ? registry.calendarAdapter(b.adapter) : undefined;
      if (b.adapter && !adapter) problems.push(`booking: unknown calendar adapter "${b.adapter}" (loaded: ${registry.list().calendar.join(", ") || "none"})`);
      else if (adapter) for (const msg of adapter.validate?.(b.config) ?? []) problems.push(`booking: ${msg}`);
      for (const [id, c] of Object.entries(b.calendars)) {
        try { new Intl.DateTimeFormat("en-US", { timeZone: c.timezone }); } catch { problems.push(`booking.calendars.${id}: unknown time zone "${c.timezone}"`); }
        if (!Object.keys(c.hours).length) problems.push(`booking.calendars.${id}: no opening hours`);
      }
      e.booking = { cfg: b, ...(adapter ? { adapter } : {}), fetch: e.fetchImpl, now: e.now, timeoutMs: ms(config.delivery.timeout), log: e.log, work: () => e.work, background: o.nudge !== false,
        onBooked: async (q, tenantId, leadId) => { await recordOutcomeIn(q, tenantId, leadId, { kind: "booked", source: "booking" }, e.conversionSettings(), e.now()); } };
    }
    for (const [name, u] of Object.entries(config.conversions?.uploaders ?? {})) {
      const a = registry.conversionAdapter(u.kind);
      if (!a) problems.push(`conversions.uploaders.${name}: unknown kind "${u.kind}" (loaded: ${registry.list().conversions.join(", ")})`);
      else for (const msg of a.validate?.(u.config) ?? []) problems.push(`conversions.uploaders.${name}: ${msg}`);
    }
    if (config.agent) {
      const a = config.agent;
      const adapter = registry.agentAdapter(a.adapter);
      if (!adapter) problems.push(`agent: unknown agent adapter "${a.adapter}" (loaded: ${registry.list().agents.join(", ") || "none"})`);
      else {
        for (const msg of adapter.validate?.(a.config) ?? []) problems.push(`agent: ${msg}`);
        if (e.messaging && e.work && e.booking) {
          e.reply = { adapter, config: a.config, timeoutMs: ms(a.timeout), messaging: e.messaging, work: e.work, booking: e.booking };
          e.messaging.agent = true;
        }
      }
    }
    if (config.chat) {
      if (!e.reply) problems.push("chat: needs a working agent, which needs messaging, engagement and booking");
      for (const n of config.chat.sources) if (!config.sources[n]) problems.push(`chat: unknown source "${n}"`);
    }
    for (const p of config.campaigns) {
      try {
        const file = resolve(dir, p);
        const raw = parse(readFileSync(file, "utf8")) as unknown;
        const c = compileCampaign(raw);
        e.campaigns.set(c.config.id, c);
      } catch (err) {
        problems.push(`campaign ${p}: ${(err as Error).message}`);
      }
    }
    if (e.db) {
      // A published proposal outlives a restart: the latest applied version overrides the file's when it is newer.
      for (const c of await loadPublished(e.db)) { const cur = e.campaigns.get(c.config.id); if (cur && newerThan(c.config.version, cur.config.version)) e.campaigns.set(c.config.id, c); }
    }
    for (const c of e.campaigns.values()) for (const m of unrunnableChecks(c, e.lookups)) problems.push(`campaign ${c.config.id}: ${m}`);
    for (const [name, s] of Object.entries(config.sources)) {
      if (!registry.source(s.preset)) problems.push(`source ${name}: unknown preset "${s.preset}" (loaded: ${registry.list().sources.join(", ")})`);
      if (!e.campaigns.has(s.campaign)) problems.push(`source ${name}: unknown campaign "${s.campaign}"`);
    }
    for (const [name, d] of Object.entries(config.destinations)) {
      const a = registry.destination(d.kind);
      if (!a) {
        problems.push(`destination ${name}: unknown kind "${d.kind}" (loaded: ${registry.list().destinations.join(", ")})`);
        continue;
      }
      for (const m of a.validate?.(e.destCfg(name)) ?? []) problems.push(`destination ${name}: ${m}`);
    }
    if (config.messaging) {
      const ma = registry.messagingAdapter(config.messaging.adapter);
      if (!ma) problems.push(`messaging: unknown adapter "${config.messaging.adapter}" (loaded: ${registry.list().messaging.join(", ")})`);
      else for (const msg of ma.validate?.(config.messaging.config) ?? []) problems.push(`messaging: ${msg}`);
      for (const t of Object.keys(config.messaging.tenants)) {
        const tz = config.messaging.tenants[t]!.timezone;
        try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { problems.push(`messaging.tenants.${t}: unknown time zone "${tz}"`); }
      }
    }
    for (const c of e.campaigns.values()) {
      for (const dest of Object.keys(config.routes)) if (!c.config.routing.destinations.some((d) => d.id === dest) && e.campaigns.size === 1) problems.push(`routes: "${dest}" is not a destination of campaign ${c.config.id}`);
    }
    if (problems.length) throw new Error(`config problems:\n  ${problems.join("\n  ")}`);
    return e;
  }

  start(): void {
    if (this.pgRunner) this.pgRunner.start();
    else this.runner.start();
    const b = this.booking;
    if (b?.adapter && b.cfg.syncMinutes > 0 && !this.syncTimer) {
      this.syncTimer = setInterval(() => { for (const [id, c] of Object.entries(b.cfg.calendars)) if (c.externalId) void this.syncBooking(id).catch((err) => this.log("error", "calendar.sync", { calendarId: id, error: (err as Error).message })); }, b.cfg.syncMinutes * 60_000);
      this.syncTimer.unref?.();
    }
    if (this.db && this.loaded.config.retention && !this.purgeTimer) {
      const run = () => void this.purge().catch((err) => this.log("error", "retention.purge", { error: (err as Error).message }));
      run();
      this.purgeTimer = setInterval(run, 3_600_000);
      this.purgeTimer.unref?.();
    }
  }

  // ---------- revenue loop (engine mode) ----------

  private async convert(tenantId: string, p: ConvertPayload, ctx: DeliverCtx): Promise<Outcome & { skipped?: string }> {
    const u = this.loaded.config.conversions?.uploaders[p.uploader];
    const a = u && this.registry.conversionAdapter(u.kind);
    if (!u || !a) return { ok: false, retry: false, error: `uploader "${p.uploader}" is no longer configured` };
    const c = await loadConversion(this.db!, tenantId, p, u, a);
    return "skipped" in c ? { ok: true, skipped: c.skipped } : a.upload(c, ctx, u.config);
  }

  private conversionSettings() {
    const c = this.loaded.config.conversions;
    return { currency: c?.currency ?? "USD", uploaders: c?.uploaders ?? {} };
  }

  async recordOutcome(tenantId: string, leadId: string, o: OutcomeInput): Promise<Recorded> {
    const r = await recordOutcome(this.db!, tenantId, leadId, o, this.conversionSettings(), this.now());
    if (r.status === "recorded") {
      this.log("info", "outcome.recorded", { leadId, kind: o.kind, source: o.source, queued: r.queued });
      if (r.queued.length && this.o.nudge !== false) void this.pgRunner!.tick().catch((e) => this.log("error", "runner.tick", { error: (e as Error).message }));
    }
    return r;
  }

  async outcomeReport(tenant: string | undefined, since?: string): Promise<Reply> {
    const tenantId = this.tenantFor(tenant);
    if (!this.db || !tenantId) return fail(422, "validation_failed", "name the tenant");
    const from = since ? Date.parse(since) : this.now() - 30 * 86_400_000;
    if (!Number.isFinite(from)) return fail(422, "validation_failed", "since must be an ISO time");
    const iso = new Date(from).toISOString();
    return { status: 200, body: { since: iso, ...(await this.db.tenantTx(tenantId, (q) => conversionReport(q, iso))) } };
  }

  /** `POST /v1/outcomes/:source`: a CRM webhook or a CSV. Each row is answered for; a bad one does not stop the rest. */
  async ingestOutcomes(name: string, req: { rawBody: string; contentType: string; headers: Headers }): Promise<Reply> {
    const src = this.loaded.config.outcomes?.sources[name];
    if (!src || !this.db) return fail(404, "unknown_source", `no outcome source named "${name}"`);
    let body: unknown;
    const csv = /csv/i.test(req.contentType);
    try { body = csv ? undefined : JSON.parse(req.rawBody); } catch { body = undefined; }
    const auth = await authenticate(src as never, {} as never, { headers: req.headers, rawBody: req.rawBody, body, ip: null }, this.verifyTurnstile);
    if (!auth.ok) return fail(401, "unauthorized", auth.reason);
    const rows = csv ? csvRows(req.rawBody) : body === undefined ? undefined : Array.isArray(body) ? body : [body];
    if (!rows) return fail(400, "bad_request", "send JSON, or CSV with content-type text/csv");
    if (rows.length > 1000) return fail(413, "payload_too_large", "at most 1000 rows a request");
    const results: Record<string, unknown>[] = [];
    for (const [i, row] of rows.entries()) results.push({ row: i + 1, ...(await this.outcomeRow(name, src, row)) });
    return { status: 200, body: { results } };
  }

  private async outcomeRow(name: string, src: NonNullable<LoadedConfig["config"]["outcomes"]>["sources"][string], row: unknown): Promise<Record<string, unknown>> {
    const get = (key: "lead" | "externalId" | "phone" | "email" | "kind" | "value" | "at") => {
      const path = src.mapping[key] ?? key;
      // A CSV header may itself hold a dot; a JSON body is walked.
      const flat = row && typeof row === "object" && path in row;
      let v: unknown = row;
      for (const part of flat ? [path] : path.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[part] : undefined;
      return typeof v === "string" ? v.trim() || undefined : typeof v === "number" ? String(v) : undefined;
    };
    const stage = get("kind")?.toLowerCase();
    const kind = Object.entries(src.kinds).find(([k]) => k.toLowerCase() === stage)?.[1] ?? (stage === "booked" || stage === "won" || stage === "lost" || stage === "paid" ? stage : undefined);
    // A stage we are not told about is normal for a CRM that sends every change.
    if (!kind) return { status: "ignored", reason: "unmapped_kind" };
    const value = get("value");
    const valueCents = value === undefined ? undefined : toCents(value);
    if (value !== undefined && valueCents === undefined) return { status: "invalid", reason: "value is not an amount" };
    const when = get("at");
    if (when && !Number.isFinite(Date.parse(when))) return { status: "invalid", reason: "at is not a time" };
    const leadId = await this.findLead(src.tenant, { lead: get("lead"), phone: get("phone"), email: get("email"), externalId: get("externalId") }, src.destination);
    if (!leadId) return { status: "not_found" };
    const r = await this.recordOutcome(src.tenant, leadId, { kind, valueCents, ...(when ? { at: new Date(when).toISOString() } : {}), source: name });
    return { ...r, ...(r.status === "not_found" ? {} : { leadId }) };
  }

  /** The newest lead of this tenant matching the first thing given: id or ref, the CRM's record id, phone, email. */
  private async findLead(tenantId: string, by: { lead?: string | undefined; phone?: string | undefined; email?: string | undefined; externalId?: string | undefined }, destination?: string): Promise<string | undefined> {
    const salt = this.loaded.config.server.hashSalt;
    return this.db!.tenantTx(tenantId, async (q) => {
      const one = async (sql: string, args: unknown[]) => (await q.query<{ id: string }>(sql, [tenantId, ...args]))[0]?.id;
      if (by.lead) {
        const ref = /^L-([0-9a-f]{8})$/i.exec(by.lead)?.[1];
        if (ref) {
          const hits = await q.query<{ id: string }>("SELECT id FROM leads WHERE tenant_id = $1 AND right(id::text, 8) = $2 LIMIT 2", [tenantId, ref.toLowerCase()]);
          return hits.length === 1 ? hits[0]!.id : undefined;
        }
        return /^[0-9a-f-]{36}$/i.test(by.lead) ? one("SELECT id FROM leads WHERE tenant_id = $1 AND id = $2", [by.lead]) : undefined;
      }
      if (by.externalId) return one("SELECT l.id FROM events e JOIN leads l ON l.id = e.lead_id WHERE e.tenant_id = $1 AND e.type = 'delivery.done' AND e.payload->>'remoteId' = $2 AND ($3::text IS NULL OR e.payload->>'destination' = $3) ORDER BY e.seq DESC LIMIT 1", [by.externalId, destination ?? null]);
      const phone = by.phone ? normalizePhone(by.phone, this.loaded.config.server.defaultCountry) : undefined;
      if (phone) return one("SELECT id FROM leads WHERE tenant_id = $1 AND phone_hash = $2 ORDER BY received_at DESC LIMIT 1", [addressHash(salt, tenantId, "phone", phone)]);
      const email = normalizeEmail(by.email);
      return email ? one("SELECT id FROM leads WHERE tenant_id = $1 AND email_hash = $2 ORDER BY received_at DESC LIMIT 1", [addressHash(salt, tenantId, "email", email)]) : undefined;
    });
  }

  /** "won 4500 L-3c4d9e1f" from a listed owner's phone. Anything else from them is an ordinary text. */
  private async ownerReply(tenantId: string, text: string): Promise<string | undefined> {
    const m = /^\s*(booked|won|lost|paid)\b(.*)$/is.exec(text);
    if (!m) return undefined;
    const ref = /\bL-[0-9a-f]{8}\b/i.exec(m[2]!)?.[0];
    const amount = m[2]!.replace(ref ?? "", "").trim().replace(/[.!]+$/, "");
    const valueCents = amount ? toCents(amount) : undefined;
    if (!ref || (amount && valueCents === undefined)) return "Not recorded. Text it like: won 4500 L-3c4d9e1f";
    const leadId = await this.findLead(tenantId, { lead: ref });
    const kind = m[1]!.toLowerCase() as OutcomeInput["kind"];
    const r = leadId ? await this.recordOutcome(tenantId, leadId, { kind, valueCents, source: "owner_sms" }) : undefined;
    return !r || r.status === "not_found" ? `No lead ${ref}.` : `${r.status === "duplicate" ? "Already recorded" : "Recorded"}: ${kind}${valueCents === undefined ? "" : ` ${(valueCents / 100).toFixed(2)}`} for ${ref}.`;
  }

  private erases(name: string): boolean {
    const d = this.loaded.config.destinations[name];
    return !!d && d.erasures && !!this.registry.destination(d.kind)?.erase;
  }

  // ---------- export, erasure, retention (engine mode) ----------

  private async personLeads(who: Person): Promise<{ tenantId: string; ids: string[]; hashes: { channel: string; hash: string }[] } | Reply> {
    if (!this.db) return fail(404, "not_found", "leads need engine mode");
    const salt = this.loaded.config.server.hashSalt;
    if ("lead" in who) {
      const tenantId = await this.tenantOfLead(who.lead);
      if (!tenantId) return fail(404, "not_found", "no such lead");
      const r = (await this.db.tenantTx(tenantId, (q) => q.query<{ phone_hash: string | null; email_hash: string | null }>("SELECT phone_hash, email_hash FROM leads WHERE id = $1", [who.lead])))[0]!;
      return { tenantId, ids: [who.lead], hashes: [...addresses("phone_hash", r.phone_hash), ...addresses("email_hash", r.email_hash)] };
    }
    const tenantId = this.tenantFor(who.tenant);
    if (!tenantId) return fail(422, "validation_failed", "name the tenant");
    const phone = who.phone ? normalizePhone(who.phone) : undefined;
    const address = phone ?? normalizeEmail(who.email);
    if (!address || !salt) return fail(422, "validation_failed", salt ? "not a phone number or email" : "server.hashSalt is needed to find a person");
    const hash = addressHash(salt, tenantId, phone ? "phone" : "email", address);
    const rows = await this.db.tenantTx(tenantId, (q) => q.query<{ id: string; phone_hash: string | null; email_hash: string | null }>(`SELECT id, phone_hash, email_hash FROM leads WHERE tenant_id = $1 AND ${phone ? "phone_hash" : "email_hash"} = $2 ORDER BY received_at`, [tenantId, hash]));
    // The one they named, and every other address their leads carry.
    return { tenantId, ids: rows.map((r) => r.id), hashes: [...addresses(phone ? "phone_hash" : "email_hash", hash), ...rows.flatMap((r) => [...addresses("phone_hash", r.phone_hash), ...addresses("email_hash", r.email_hash)])] };
  }

  async exportPerson(who: Person): Promise<Reply> {
    const p = await this.personLeads(who);
    if ("status" in p) return p;
    return { status: 200, body: { leads: await this.db!.tenantTx(p.tenantId, (q) => exportLeads(q, p.ids)) } };
  }

  /** The person asked. Their addresses are suppressed even when no lead has them, so a later lead is not contacted. */
  async erasePerson(who: Person): Promise<Reply> {
    const p = await this.personLeads(who);
    if ("status" in p) return p;
    await this.freeVisits(p.tenantId, p.ids);
    const erased: string[] = [];
    const all: Erasure = { notified: [], manual: [], unsentOptOuts: [] };
    await this.db!.tenantTx(p.tenantId, async (q) => {
      for (const h of p.hashes) await q.query("INSERT INTO suppressions (tenant_id, address_hash, channel, reason) VALUES ($1,$2,$3,'erased') ON CONFLICT (tenant_id, address_hash, channel) DO UPDATE SET reason = 'erased'", [p.tenantId, h.hash, h.channel]);
      for (const id of p.ids) {
        const r = await eraseLead(q, p.tenantId, id, { at: new Date(this.now()).toISOString(), why: "request", erases: (d) => this.erases(d) });
        if (!r) continue;
        erased.push(id);
        for (const k of ["notified", "manual", "unsentOptOuts"] as const) all[k] = [...new Set([...all[k], ...r[k]])];
      }
    });
    this.nudgeRunner();
    return { status: 200, body: { erased, ...all } };
  }

  /** Cancel visits still ahead the ordinary way, so the slot and the outside calendar are freed. */
  private async freeVisits(tenantId: string, leadIds: string[]): Promise<void> {
    const ahead = await this.db!.tenantTx(tenantId, (q) => q.query<{ id: string }>("SELECT id FROM bookings WHERE lead_id = ANY($1::uuid[]) AND status = 'booked' AND starts_at > $2::timestamptz", [leadIds, new Date(this.now()).toISOString()]));
    if (this.requireBooking()) for (const b of ahead) await this.cancelBooking(b.id, "erased", "operator");
  }

  /** Erase what is past its keep-by date. Local only: age is no request from the person, so nothing is suppressed or sent on. */
  async purge(): Promise<{ erased: number }> {
    const r = this.loaded.config.retention;
    let erased = 0;
    if (!r || !this.db) return { erased };
    const tenants = new Set([...Object.keys(r.tenants), ...Object.values(this.loaded.config.sources).flatMap((s) => (s.tenant ? [s.tenant] : []))]);
    for (const tenantId of tenants) {
      const days = r.tenants[tenantId] ?? r.days;
      if (!days) continue;
      const at = new Date(this.now()).toISOString();
      const cutoff = new Date(this.now() - days * 86_400_000).toISOString();
      let count = 0;
      for (;;) {
        const ids = await expiredLeads(this.db, tenantId, cutoff, at, 200);
        for (const id of ids) if (await this.db.tenantTx(tenantId, (q) => eraseLead(q, tenantId, id, { at, why: "retention" }))) count++;
        if (ids.length < 200) break;
      }
      if (count) this.log("info", "retention.purge", { tenantId, erased: count });
      erased += count;
    }
    return { erased };
  }

  private suppresses(name: string): boolean {
    const d = this.loaded.config.destinations[name];
    return !!d && d.suppressions && !!this.registry.destination(d.kind)?.suppress;
  }

  private destCfg(name: string): Record<string, unknown> {
    return Object.fromEntries(Object.entries(this.loaded.config.destinations[name] ?? {}).filter(([k]) => !DEST_META.has(k)));
  }

  private async deliverTo(name: string, lead: LeadExport, ctx: DeliverCtx): Promise<Outcome> {
    const a = this.registry.destination(this.loaded.config.destinations[name]!.kind)!;
    const cfg = this.destCfg(name);
    try {
      return await a.deliver(a.map(lead, cfg), ctx, cfg);
    } catch (e) {
      const err = e as Error;
      // A throwing `map` will throw again next time; a throwing `deliver` is most likely the network.
      return { ok: false, retry: err.name === "TimeoutError" || /fetch|network|timeout|ECONN|ENOTFOUND/i.test(err.message), error: err.name === "TimeoutError" ? "timeout" : err.message };
    }
  }

  private ctxFor(key: string): DeliverCtx {
    return { idempotencyKey: key, fetch: this.fetchImpl, now: this.now, timeoutMs: ms(this.loaded.config.delivery.timeout), signal: AbortSignal.timeout(ms(this.loaded.config.delivery.timeout)) };
  }

  // ---------- operations: readiness, lead flow, quality ----------

  /** The setup board. A step is green only when a probe or real traffic of the last 30 days proved it. */
  async readiness(tenant: string | undefined): Promise<Reply> {
    const tenantId = this.tenantFor(tenant);
    if (!this.db || !tenantId) return fail(422, "validation_failed", "name the tenant");
    const { config } = this.loaded;
    const report = await this.doctor();
    const seen = await this.db.tenantTx(tenantId, (q) => evidence(q, this.now()));
    type Status = "green" | "red" | "unproven";
    const steps: { id: string; title: string; status: Status; detail?: string; how?: string }[] = [];
    const add = (id: string, title: string, status: Status, how: string, detail?: string) => steps.push({ id, title, status, ...(detail ? { detail } : {}), ...(status === "green" ? {} : { how }) });
    const checks = (scope: string) => report.checks.filter((c) => c.scope === scope);
    const failed = (scope: string) => checks(scope).find((c) => !c.green);
    const passed = (scope: string) => checks(scope).some((c) => c.green && !c.skipped);

    const db = checks("engine").find((c) => c.probe === "database")!;
    add("database", "Database reachable and migrated", db.green ? "green" : "red", "check database.url", db.detail);
    const mine = Object.entries(config.sources).filter(([, s]) => s.tenant === tenantId);
    if (!mine.length) add("source", "A lead source", "red", "add a source with this tenant to the config");
    const routed = new Set(Object.values(config.routes).flat());
    for (const [name, s] of mine) {
      add(`campaign:${s.campaign}`, `Campaign ${s.campaign} compiles`, this.campaigns.has(s.campaign) ? "green" : "red", "fix the campaign file");
      add(`source:${name}`, `Source ${name} has delivered a lead`, seen.sources.has(name) ? "green" : "unproven", `send a test lead to POST /v1/ingest/${name}`);
    }
    for (const name of routed) {
      const bad = failed(`destination:${name}`);
      const status: Status = bad || seen.parked.has(name) ? "red" : seen.delivered.has(name) || passed(`destination:${name}`) ? "green" : "unproven";
      add(`destination:${name}`, `Destination ${name} accepts leads`, status, "send a test lead, or run `doctor --write`; retry parked jobs with job.retry", bad?.detail);
    }
    if (config.messaging) {
      const bad = report.checks.find((c) => (c.scope === "messaging" || c.scope === `messaging:${tenantId}`) && !c.green);
      add("messaging", "A text or email has been sent", bad ? "red" : seen.texted ? "green" : "unproven", "finish the messaging settings (and carrier registration), then send a test lead with consent", bad?.detail);
    }
    if (config.booking && Object.values(config.booking.calendars).some((c) => c.tenant === tenantId)) {
      const bad = failed("booking");
      add("booking", "Calendar open for booking", bad ? "red" : "green", "fix the calendar's hours or its outside-calendar connection", bad?.detail);
    }
    for (const name of Object.keys(config.conversions?.uploaders ?? {})) {
      const bad = failed(`conversion:${name}`);
      add(`conversion:${name}`, `Uploader ${name} accepts conversions`, bad || seen.uploadFailed.has(name) ? "red" : seen.uploaded.has(name) ? "green" : "unproven", "record a result for a test lead that has a click id, then check outcome.report", bad?.detail);
    }
    add("owner", "A person who can approve changes", seen.owners ? "green" : "red", "add a member with role owner to the members table");
    return { status: 200, body: { ready: steps.every((s) => s.status === "green"), steps } };
  }

  async monitorCheck(tenant: string | undefined): Promise<Reply> {
    const tenantId = this.tenantFor(tenant);
    if (!this.db || !tenantId) return fail(422, "validation_failed", "name the tenant");
    const sources = Object.entries(this.loaded.config.sources).filter(([, s]) => s.tenant === tenantId).map(([n]) => n);
    const alerts = await this.db.tenantTx(tenantId, (q) => monitor(q, sources, this.now()));
    return { status: 200, body: { ok: !alerts.length, alerts } };
  }

  async qualityLedger(tenant: string | undefined, o: { by: LedgerKey; windowDays: number; minLeads: number }): Promise<Reply> {
    const tenantId = this.tenantFor(tenant);
    if (!this.db || !tenantId) return fail(422, "validation_failed", "name the tenant");
    const since = this.now() - o.windowDays * 86_400_000;
    const isJunk = (campaignId: string, route: string) => !!this.campaigns.get(campaignId)?.config.routing.destinations.some((d) => d.id === route && d.kind === "reject");
    const r = await this.db.tenantTx(tenantId, (q) => ledger(q, { by: o.by, since, minLeads: o.minLeads, isJunk }));
    return { status: 200, body: { since: new Date(since).toISOString(), ...r } };
  }

  // ---------- web chat ----------

  private chatLimits(): ChatLimits | undefined {
    const c = this.loaded.config.chat;
    return c && this.reply ? { secret: c.secret, ttlMs: ms(c.ttl), maxMessages: c.maxMessages } : undefined;
  }

  /** A visitor's message. The token names one lead and was given only to the page that created it. */
  async chatMessage(b: { token?: unknown; text?: unknown }): Promise<Reply> {
    const limits = this.chatLimits();
    if (!limits || !this.db) return fail(404, "not_found", "chat is not configured");
    const who = typeof b.token === "string" ? readChatToken(limits, b.token, this.now()) : null;
    if (!who) return fail(401, "unauthorized", "the chat token is wrong or has expired");
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text || text.length > 1000) return fail(422, "validation_failed", "text must be 1 to 1000 characters");
    const r = await chat(this.db, this.reply!, limits, who, text);
    if (r.status !== "ok") {
      if (r.status === "gone") return fail(404, "not_found", "this conversation is closed");
      return r.status === "busy" ? fail(409, "busy", "the last message is still being answered") : fail(429, "rate_limited", "this conversation has reached its limit");
    }
    this.nudgeRunner();
    return { status: 200, body: { text: r.text, handoff: r.handoff } };
  }

  // ---------- intake ----------

  async ingest(sourceName: string, req: IngestRequest, idempotencyKey?: string): Promise<Reply> {
    if (this.draining) return fail(503, "shutting_down", "server is shutting down; retry", {}, { "retry-after": "5" });
    const src = this.loaded.config.sources[sourceName];
    if (!src) return fail(404, "unknown_source", `no source named "${sourceName}"`);
    const adapter = this.registry.source(src.preset)!;

    const perMinute = src.rateLimit?.perMinute ?? this.loaded.config.server.rateLimit.perMinute;
    const rlKey = `${sourceName}:${req.ip ?? "unknown"}`;
    let rl = this.limiters.get(rlKey);
    if (!rl) this.limiters.set(rlKey, (rl = new RateLimiter(perMinute / 60, perMinute, this.now())));
    const wait = rl.take(this.now());
    if (wait > 0) return fail(429, "rate_limited", "too many requests", {}, { "retry-after": String(Math.ceil(wait / 1000)) });

    const auth = await authenticate(src, adapter, { headers: req.headers, rawBody: req.rawBody, body: req.body, ip: req.ip }, this.verifyTurnstile, req.dryRun);
    if (!auth.ok) return fail(401, "unauthorized", auth.reason);
    const body = stripAuthFields(req.body, src, adapter);

    if (!idempotencyKey || req.dryRun) return this.process(sourceName, body, req);
    const scoped = `${sourceName}:${idempotencyKey}`;
    const bodyHash = sha(req.rawBody);
    const hit = this.idem.get(scoped);
    if (hit) {
      if (hit.bodyHash !== bodyHash) return fail(422, "idempotency_key_reused", "this Idempotency-Key was already used with a different body");
      return { ...hit.reply, headers: { ...hit.reply.headers, "idempotent-replay": "true" } };
    }
    if (this.idemInflight.has(scoped)) return fail(409, "request_in_progress", "a request with this Idempotency-Key is still being processed");
    this.idemInflight.add(scoped);
    try {
      const reply = await this.process(sourceName, body, req);
      if (reply.status < 500 && reply.status !== 429) {
        this.idem.set(scoped, { bodyHash, reply });
        if (this.idem.size > 10_000) this.idem.delete(this.idem.keys().next().value!);
      }
      return reply;
    } finally {
      this.idemInflight.delete(scoped);
    }
  }

  private async process(sourceName: string, body: unknown, req: IngestRequest): Promise<Reply> {
    const { config } = this.loaded;
    const src = config.sources[sourceName]!;
    const now = this.now();
    const prepared = await prepare(config, config.server.hashSalt, {
      sourceName, source: src, adapter: this.registry.source(src.preset)!, campaign: this.campaigns.get(src.campaign)!, body,
      ip: req.ip, userAgent: req.headers.get("user-agent"), referer: req.headers.get("referer"), now,
      lookups: { lookups: this.lookups, fetch: this.fetchImpl, now: this.now },
    });
    if (!prepared.ok) {
      this.log("info", "lead.rejected", { source: sourceName, issues: prepared.issues.map((i) => i.path) });
      return req.dryRun ? { status: 200, body: { valid: false, issues: prepared.issues, ...(prepared.consentNotes.length ? { consentNotes: prepared.consentNotes } : {}) } } : fail(422, "validation_failed", "the lead did not pass validation", { issues: prepared.issues, ...(prepared.consentNotes.length ? { consentNotes: prepared.consentNotes } : {}) });
    }
    const p = prepared.value;

    // Plan: each routed destination is delivered now (sync), queued (async) or skipped (no consent).
    const plan = p.destinations.map((name) => {
      const d = config.destinations[name]!;
      if (d.requiresConsent && !p.lead.consent[d.requiresConsent]?.granted) return { name, action: "skip" as const, reason: "no_consent" };
      return { name, action: d.mode };
    });

    if (req.dryRun) {
      return {
        status: 200,
        body: {
          valid: true,
          lead: { campaignId: p.lead.campaignId, fields: p.lead.fields, score: p.lead.score, tier: p.lead.tier, consent: Object.keys(p.lead.consent) },
          route: { destination: p.lead.route, kind: p.routeKind, reasonCodes: p.reasonCodes, deliveries: Object.fromEntries(plan.map((x) => [x.name, x.action === "skip" ? `skip:${x.reason}` : x.action])) },
          ...(p.consentNotes.length ? { consentNotes: p.consentNotes } : {}),
          wouldDedupe: this.db ? false : this.isDup(p.dedupeKey) !== undefined,
        },
      };
    }

    if (this.db) return this.processPg(sourceName, src.tenant!, p, plan, now);

    const dup = this.isDup(p.dedupeKey);
    if (dup) {
      this.log("info", "lead.deduped", { source: sourceName, leadId: dup.leadId });
      return { status: 200, body: { leadId: dup.leadId, deduped: true, correlationId: dup.correlationId } };
    }
    const asyncCount = plan.filter((x) => x.action === "async").length;
    if (this.runner.pending + asyncCount > config.delivery.maxQueue) return fail(503, "queue_full", "delivery queue is full; retry later", {}, { "retry-after": "30" });

    const pend = this.pending.get(p.dedupeKey);
    const lead: LeadExport = pend ? { ...p.lead, leadId: pend.leadId } : p.lead;
    const delivered = pend?.delivered ?? new Set<string>();
    const keyFor = (name: string) => `${lead.leadId}:${name}:lead.created`;
    const deliveries: Record<string, string> = {};

    await Promise.all(
      plan.filter((x) => x.action === "sync").map(async ({ name }) => {
        if (delivered.has(name)) { deliveries[name] = "delivered"; return; }
        let out: Outcome = { ok: false, retry: true, error: "not attempted" };
        for (let attempt = 1; attempt <= config.delivery.syncAttempts; attempt++) {
          out = await this.deliverTo(name, lead, this.ctxFor(keyFor(name)));
          if (out.ok || !out.retry) break;
          if (attempt < config.delivery.syncAttempts) await new Promise((r) => setTimeout(r, 200 * 2 ** (attempt - 1)));
        }
        if (out.ok) delivered.add(name);
        deliveries[name] = out.ok ? "delivered" : `failed:${out.error}`;
      }),
    );
    if (plan.some((x) => x.action === "sync" && !delivered.has(x.name))) {
      this.pending.set(p.dedupeKey, { leadId: lead.leadId, delivered });
      this.log("warn", "lead.delivery_failed", { source: sourceName, leadId: lead.leadId, deliveries });
      return fail(502, "delivery_failed", "a required destination did not accept the lead; retry this request", { leadId: lead.leadId, deliveries }, { "retry-after": "5" });
    }
    this.pending.delete(p.dedupeKey);

    for (const x of plan) {
      if (x.action === "async") {
        this.runner.enqueue({ id: randomUUID(), leadId: lead.leadId, destination: x.name, lead, idempotencyKey: keyFor(x.name) });
        deliveries[x.name] = "queued";
      } else if (x.action === "skip") deliveries[x.name] = `skipped:${x.reason}`;
    }
    this.dedupe.set(p.dedupeKey, { leadId: lead.leadId, correlationId: p.correlationId, at: now });
    this.log("info", "lead.accepted", { source: sourceName, leadId: lead.leadId, route: lead.route, tier: lead.tier, deliveries });
    return {
      status: Object.values(deliveries).includes("queued") ? 202 : 201,
      body: { leadId: lead.leadId, deduped: false, correlationId: p.correlationId, route: lead.route, tier: lead.tier, score: lead.score, deliveries, ...(p.consentNotes.length ? { consentNotes: p.consentNotes } : {}) },
    };
  }

  /** Engine mode: one transaction records the lead, its events and its delivery jobs; nothing is sent inside the request. */
  private async processPg(sourceName: string, tenantId: string, p: import("./intake.js").Prepared, plan: { name: string; action: string; reason?: string }[], now: number): Promise<Reply> {
    const { config } = this.loaded;
    const campaign = this.campaigns.get(config.sources[sourceName]!.campaign)!;
    const piiKeys = new Set(campaign.config.fields.filter((f) => f.pii !== "none").map((f) => f.key));
    const skipped = Object.fromEntries(plan.filter((x) => x.action === "skip").map((x) => [x.name, x.reason ?? "skipped"]));
    const fieldKey = (type: string) => campaign.config.fields.find((f) => f.type === type)?.key;
    const country = config.server.defaultCountry;
    const val = (k: string | undefined) => (k && typeof p.lead.fields[k] === "string" ? (p.lead.fields[k] as string) : undefined);
    const phone = normalizePhone(val(fieldKey("phone")), country);
    const email = normalizeEmail(val(fieldKey("email")));
    const first = val("first_name") ?? val("firstName") ?? val("full_name")?.split(/\s+/)[0] ?? val("name")?.split(/\s+/)[0];
    const zip = val(fieldKey("postal_code"));
    const reach = { ...(phone ? { phone } : {}), ...(email ? { email } : {}), ...(first ? { firstName: first } : {}), ...(zip ? { zip } : {}) };
    const sl = config.messaging?.speedToLead;
    const sends = sl && phone && sl.routes.includes(p.lead.route) ? [{ step: "speed-to-lead:sms", channel: "sms", template: sl.template }] : [];
    const g = this.work?.cfg;
    const rep = g?.repTasks[p.lead.route];
    const enroll = g?.nurture && g.nurture.route === p.lead.route ? g.nurture.sequence : undefined;
    const work = this.work && (rep || enroll) ? { rt: this.work, ...(rep ? { task: { kind: rep.kind, title: rep.title ?? REP_TITLE[rep.kind], priority: rep.priority, dueAt: slaDueAt(p.lead.tier, now, g!.sla.minutes), meta: { route: p.lead.route } } } : {}), ...(enroll ? { enroll } : {}) } : undefined;
    const conv = this.loaded.config.conversions;
    const predicted = campaign.config.conversionValues?.byTier[p.lead.tier];
    const qualified = conv && predicted !== undefined && p.routeKind !== "reject" ? { valueCents: predicted, currency: conv.currency, uploaders: conv.uploaders } : undefined;
    const res = await commitLead(this.db!, {
      tenantId, lead: p.lead, source: sourceName, piiKeys, dedupeKey: p.dedupeKey, dedupeWindowMs: ms(config.dedupe.window), now,
      campaignVersion: campaign.config.version, reasons: p.reasonCodes, checks: p.checks, destinations: plan.map((x) => x.name), skipped,
      reach, hashSalt: config.server.hashSalt, suppresses: (name) => this.suppresses(name), sends, ...(qualified ? { qualified } : {}), ...(work ? { work } : {}),
      consentChannels: Object.fromEntries(campaign.config.consent.map((c) => [c.id, consentChannels(c)])),
    });
    if (res.status === "duplicate") {
      this.log("info", "lead.deduped", { source: sourceName, leadId: res.leadId });
      return { status: 200, body: { leadId: res.leadId, deduped: true, correlationId: p.correlationId } };
    }
    const deliveries = Object.fromEntries(plan.map((x) => [x.name, x.action === "skip" ? `skipped:${x.reason}` : "queued"]));
    this.log("info", "lead.accepted", { source: sourceName, leadId: res.leadId, route: p.lead.route, tier: p.lead.tier, deliveries });
    if (this.o.nudge !== false) void this.pgRunner!.tick().catch((e) => this.log("error", "runner.tick", { error: (e as Error).message }));
    return { status: Object.values(deliveries).includes("queued") ? 202 : 201, body: { leadId: res.leadId, deduped: false, ...this.chatFor(sourceName, tenantId, res.leadId, p.routeKind), correlationId: p.correlationId, route: p.lead.route, tier: p.lead.tier, score: p.lead.score, deliveries, ...(p.consentNotes.length ? { consentNotes: p.consentNotes } : {}) } };
  }

  /** Only for a lead this request created: a duplicate answer must never hand out someone else's conversation. */
  private chatFor(source: string, tenantId: string, leadId: string, routeKind: string): { chatToken?: string } {
    const limits = this.chatLimits();
    return limits && routeKind !== "reject" && this.loaded.config.chat!.sources.includes(source) ? { chatToken: chatToken(limits, tenantId, leadId, this.now()) } : {};
  }

  // ---------- messaging (engine mode) ----------

  private requireMessaging(): MessagingRuntime {
    if (!this.messaging || !this.db) throw new Error("messaging is not configured");
    return this.messaging;
  }

  /** The tenant that owns a lead, for admin calls that name only the lead. Owner role: it reads across tenants on purpose. */
  async tenantOfLead(leadId: string): Promise<string | undefined> {
    if (!this.db || !/^[0-9a-f-]{36}$/i.test(leadId)) return undefined;
    return (await this.db.tx((q) => q.query<{ tenant_id: string }>("SELECT tenant_id FROM leads WHERE id = $1", [leadId])))[0]?.tenant_id;
  }

  /** `message.send`: queue one step through the send gate. Idempotent on (lead, step). */
  async sendMessage(leadId: string, input: Omit<EnsureInput, "leadId">): Promise<EnsureResult> {
    const rt = this.requireMessaging();
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return { status: "not_found" };
    if (!rt.adapter.channels.includes(input.channel)) return { status: "conflict", message: `adapter "${rt.adapter.id}" does not send ${input.channel}` };
    return ensureMessage(this.db!, rt, tenantId, { ...input, leadId });
  }

  async messages(leadId: string): Promise<MessageState[] | undefined> {
    this.requireMessaging();
    const tenantId = await this.tenantOfLead(leadId);
    return tenantId ? messageStates(this.db!, tenantId, leadId) : undefined;
  }

  /**
   * An inbound text from the carrier. The adapter proves the request is the carrier's (fails closed), the engine finds
   * the tenant from the number texted and decides (STOP, START, HELP or a reply); the adapter renders the answer.
   */
  async inboundSms(req: InboundRequest): Promise<{ status: number; contentType: string; body: string }> {
    const m = this.messaging;
    const rx = m?.adapter.inbound;
    const none = { status: 404, contentType: "application/json", body: JSON.stringify({ code: "not_found", message: "inbound texts are not configured" }) };
    if (!m || !rx || !this.db) return none;
    const secret = m.cfg.webhookSecret;
    const form = secret ? rx.verify(req, secret) : undefined; // no secret, no header or a mismatch: nothing is read
    if (!form) return { status: 401, contentType: "application/json", body: JSON.stringify({ code: "unauthorized", message: "bad signature" }) };
    let sms;
    try { sms = rx.parse(form); } catch (e) { return { status: 400, contentType: "application/json", body: JSON.stringify({ code: "bad_request", message: (e as Error).message }) }; }
    const to = normalizePhone(sms.to, this.loaded.config.server.defaultCountry) ?? sms.to;
    const tenantId = m.cfg.numbers[to];
    const ack = { status: 200, contentType: rx.reply(null).contentType, body: rx.reply(null).body };
    if (!tenantId) { this.log("info", "sms.unknown_number"); return ack; } // a number no tenant owns is acknowledged and ignored
    const from = normalizePhone(sms.from, this.loaded.config.server.defaultCountry);
    if (from && this.loaded.config.outcomes?.ownerPhones[from] === tenantId) {
      const answer = await this.ownerReply(tenantId, sms.body);
      if (answer) { const o = rx.reply(answer); return { status: 200, contentType: o.contentType, body: o.body }; }
    }
    const r: InboundResult = await handleInboundSms(this.db, m, tenantId, sms);
    this.log("info", "sms.inbound", { tenantId, kind: r.kind, duplicate: r.duplicate, known: r.known });
    const out = rx.reply(r.reply);
    return { status: 200, contentType: out.contentType, body: out.body };
  }

  async unsubscribe(token: string): Promise<boolean> {
    const m = this.messaging;
    return !!m && !!this.db && unsubscribeEmail(this.db, m, token);
  }

  // ---------- proposals: campaign changes, replay, decision, apply (engine mode) ----------

  private proposalFail(r: { http: number; code: string; message: string; details?: unknown }): Reply {
    return fail(r.http, r.code, r.message, r.details ? { details: r.details } : {});
  }
  private async tenantOfProposal(id: string): Promise<string | undefined> {
    if (!this.db || !/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return (await this.db.tx((q) => q.query<{ tenant_id: string }>("SELECT tenant_id FROM documents WHERE id = $1 AND kind = 'campaign'", [id])))[0]?.tenant_id;
  }
  async proposeChange(b: { tenant?: string; campaign?: unknown; title?: string; requiredRole?: string }, actor = "agent"): Promise<Reply> {
    if (!this.proposals || !this.db) return fail(404, "not_found", "proposals need engine mode");
    const tenantId = this.tenantFor(b.tenant);
    if (!tenantId) return fail(422, "validation_failed", "name the tenant");
    if (b.campaign === undefined) return fail(422, "validation_failed", "send a campaign");
    const rt = this.proposals;
    const r = await this.db.tenantTx(tenantId, (q) => proposeCampaign(q, rt, tenantId, { campaign: b.campaign, title: b.title, actor, requiredRole: b.requiredRole }));
    return r.status === "fail" ? this.proposalFail(r) : { status: r.created ? 201 : 200, body: r.proposal as unknown as Record<string, unknown> };
  }
  async proposalList(tenant?: string, status?: string): Promise<Reply> {
    const tenantId = this.tenantFor(tenant);
    if (!this.db || !tenantId) return fail(422, "validation_failed", "name the tenant");
    return { status: 200, body: { proposals: await this.db.tenantTx(tenantId, (q) => listProposals(q, { status })) } };
  }
  async proposalGet(id: string): Promise<Reply> {
    const t = await this.tenantOfProposal(id);
    const p = t ? await this.db!.tenantTx(t, (q) => getProposal(q, id)) : undefined;
    return p ? { status: 200, body: p as unknown as Record<string, unknown> } : fail(404, "not_found", "no such proposal");
  }
  /** What a proposal would do to the tenant's recent leads, recomputed now (a pending proposal only). */
  async proposalReplay(id: string, windowDays?: number): Promise<Reply> {
    const t = await this.tenantOfProposal(id);
    if (!t || !this.proposals) return fail(404, "not_found", "no such proposal");
    const rt = this.proposals;
    const r = await this.db!.tenantTx(t, (q) => recomputeImpact(q, rt, id, windowDays));
    return r.status === "fail" ? this.proposalFail(r) : { status: 200, body: r.proposal as unknown as Record<string, unknown> };
  }
  /** A named person decides. Approving also applies it; an apply that cannot land shows in `apply.error` and can be retried. */
  async proposalDecide(id: string, b: { decision?: string; reason?: string; actor?: Actor }): Promise<Reply> {
    const t = await this.tenantOfProposal(id);
    if (!t || !this.proposals) return fail(404, "not_found", "no such proposal");
    if (b.decision !== "approve" && b.decision !== "reject") return fail(422, "validation_failed", "decision must be approve or reject");
    const a = b.actor;
    if (!a || (a.kind === "member" ? typeof a.userId !== "string" : a.kind !== "chat" || typeof a.platform !== "string" || typeof a.id !== "string")) return fail(422, "validation_failed", "actor must be {kind:\"member\",userId} or {kind:\"chat\",platform,id}");
    const rt = this.proposals;
    const r = await this.db!.tenantTx(t, async (q) => {
      const d = await decideProposal(q, rt, id, { decision: b.decision as "approve" | "reject", reason: b.reason, actor: a });
      if (d.status === "ok" && d.changed && b.decision === "approve") return await applyProposal(q, rt, id, "engine");
      return d;
    });
    return r.status === "fail" ? this.proposalFail(r) : { status: 200, body: r.proposal as unknown as Record<string, unknown> };
  }
  async proposalApply(id: string): Promise<Reply> {
    const t = await this.tenantOfProposal(id);
    if (!t || !this.proposals) return fail(404, "not_found", "no such proposal");
    const rt = this.proposals;
    const r = await this.db!.tenantTx(t, (q) => applyProposal(q, rt, id, "admin"));
    return r.status === "fail" ? this.proposalFail(r) : { status: 200, body: r.proposal as unknown as Record<string, unknown> };
  }

  // ---------- booking: slots, bookings, outside calendar (engine mode) ----------

  private bookingFail(r: { http: number; code: string; message: string; details?: Record<string, unknown> }): Reply {
    return fail(r.http, r.code, r.message, r.details ? { details: r.details } : {});
  }
  private requireBooking(): BookingRuntime | undefined {
    return this.booking && this.db ? this.booking : undefined;
  }
  private async tenantOfBooking(id: string): Promise<string | undefined> {
    if (!this.db || !/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return (await this.db.tx((q) => q.query<{ tenant_id: string }>("SELECT tenant_id FROM bookings WHERE id = $1", [id])))[0]?.tenant_id;
  }
  /** Offered start times for a lead (what `bookLead` accepts), in the calendar's own zone. */
  async slots(leadId: string, o: { calendarId?: string | undefined; service?: string | undefined; from?: string | undefined; limit?: number | undefined }): Promise<Reply> {
    const rt = this.requireBooking();
    if (!rt) return fail(404, "not_found", "booking is not configured");
    const from = o.from ? Date.parse(o.from) : undefined;
    if (o.from && !Number.isFinite(from)) return fail(422, "validation_failed", "from must be an ISO time");
    if (o.limit !== undefined && !(Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= 20)) return fail(422, "validation_failed", "limit must be 1 to 20");
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const r = await this.db!.tenantTx(tenantId, (q) => listSlots(q, rt, tenantId, leadId, { ...(o.calendarId ? { calendarId: o.calendarId } : {}), ...(o.service ? { service: o.service } : {}), ...(from !== undefined ? { from } : {}), ...(o.limit ? { limit: o.limit } : {}) }));
    if (r.status === "fail") return this.bookingFail(r);
    const { status: _s, ...body } = r;
    return { status: 200, body };
  }
  async bookLead(leadId: string, b: { start?: string; end?: string; calendarId?: string; service?: string; notes?: string }, actor = "agent"): Promise<Reply> {
    const rt = this.requireBooking();
    if (!rt) return fail(404, "not_found", "booking is not configured");
    if (!b.start) return fail(422, "validation_failed", "send start");
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const r = await this.db!.tenantTx(tenantId, (q) => bookSlot(q, rt, tenantId, leadId, { start: b.start!, ...(b.end ? { end: b.end } : {}), ...(b.calendarId ? { calendarId: b.calendarId } : {}), ...(b.service ? { service: b.service } : {}), ...(b.notes ? { notes: b.notes } : {}), actor }));
    if (r.status === "fail") return this.bookingFail(r);
    this.afterBooking(r.booking.calendarId, tenantId);
    return { status: r.created ? 201 : 200, body: r.booking as unknown as Record<string, unknown> };
  }
  async bookings(leadId: string): Promise<Reply> {
    const rt = this.requireBooking();
    if (!rt) return fail(404, "not_found", "booking is not configured");
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    return { status: 200, body: { bookings: await this.db!.tenantTx(tenantId, (q) => listBookings(q, rt, leadId)) } };
  }
  async cancelBooking(id: string, reason: string, actor = "agent"): Promise<Reply> {
    const rt = this.requireBooking();
    if (!rt) return fail(404, "not_found", "booking is not configured");
    const tenantId = await this.tenantOfBooking(id);
    if (!tenantId) return fail(404, "not_found", "no such booking");
    const r = await this.db!.tenantTx(tenantId, (q) => cancelBooking(q, rt, tenantId, id, reason || "cancelled", actor));
    if (r.status === "fail") return this.bookingFail(r);
    if (r.changed) this.afterBooking(r.booking.calendarId, tenantId);
    return { status: 200, body: { ...(r.booking as unknown as Record<string, unknown>), changed: r.changed } };
  }
  async rescheduleBooking(id: string, b: { start?: string }, actor = "agent"): Promise<Reply> {
    const rt = this.requireBooking();
    if (!rt) return fail(404, "not_found", "booking is not configured");
    if (!b.start) return fail(422, "validation_failed", "send start");
    const tenantId = await this.tenantOfBooking(id);
    if (!tenantId) return fail(404, "not_found", "no such booking");
    const r = await this.db!.tenantTx(tenantId, (q) => rescheduleBooking(q, rt, tenantId, id, { start: b.start!, actor }));
    if (r.status === "fail") return this.bookingFail(r);
    this.afterBooking(r.booking.calendarId, tenantId);
    return { status: 201, body: r.booking as unknown as Record<string, unknown> };
  }
  /** A change reached the database: push it to the outside calendar without making the caller wait. */
  private afterBooking(calendarId: string, tenantId: string): void {
    const rt = this.booking;
    if (rt?.adapter && rt.background && rt.cfg.calendars[calendarId]?.externalId) void syncCalendar(this.db!, rt, tenantId, calendarId).catch((err) => this.log("error", "calendar.sync", { calendarId, error: (err as Error).message }));
  }
  /** Push pending bookings and pull busy time for one calendar now. */
  async syncBooking(calendarId: string): Promise<Reply> {
    const rt = this.requireBooking();
    if (!rt) return fail(404, "not_found", "booking is not configured");
    const tenantId = rt.cfg.calendars[calendarId]?.tenant;
    if (!tenantId) return fail(404, "not_found", "no such calendar");
    const r = await syncCalendar(this.db!, rt, tenantId, calendarId);
    return "status" in r && r.status === "fail" ? this.bookingFail(r) : { status: 200, body: r as unknown as Record<string, unknown> };
  }

  // ---------- work: tasks, hand-offs, sequences (engine mode) ----------

  private requireWork(): WorkRuntime {
    if (!this.work || !this.db) throw new Error("engagement is not configured");
    return this.work;
  }
  /** The tenant of a task row (hand-offs are tasks), for calls that name only its id. Owner role, as `tenantOfLead`. */
  private async tenantOfTask(id: string): Promise<string | undefined> {
    if (!this.db || !/^[0-9a-f-]{36}$/i.test(id)) return undefined;
    return (await this.db.tx((q) => q.query<{ tenant_id: string }>("SELECT tenant_id FROM tasks WHERE id = $1", [id])))[0]?.tenant_id;
  }
  /** For tenant-wide lists: `?tenant=` or the one tenant the config has. */
  tenantFor(tenant?: string): string | undefined {
    if (tenant) return tenant;
    const all = [...new Set(Object.values(this.loaded.config.sources).flatMap((s) => (s.tenant ? [s.tenant] : [])))];
    return all.length === 1 ? all[0] : undefined;
  }
  private nudgeRunner(): void { this.work?.nudge?.(); }

  private handoffReply(r: HandoffResult, okStatus = 200): Reply {
    if (r.status === "ok") return { status: r.created ? 201 : okStatus, body: r.handoff as unknown as Record<string, unknown> };
    if (r.status === "not_found") return fail(404, "not_found", "not found");
    if (r.status === "no_handoff") return fail(404, "no_handoff", "the lead has no active hand-off");
    return fail(409, r.code, r.message, r.takenBy ? { details: { takenBy: r.takenBy } } : {});
  }

  /** `handoff.open`: a person takes the conversation. One active hand-off per lead; asking again returns it. */
  async openHandoff(leadId: string, b: { reason?: string; note?: string; actor?: string }): Promise<Reply> {
    const rt = this.requireWork();
    if (!HANDOFF_REASONS.includes(b.reason as HandoffReason)) return fail(422, "validation_failed", `reason must be one of ${HANDOFF_REASONS.join(", ")}`);
    if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > 280)) return fail(422, "validation_failed", "note is at most 280 characters");
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const r = await this.db!.tenantTx(tenantId, (q) => openHandoff(q, rt, tenantId, leadId, { reason: b.reason as HandoffReason, note: b.note, actor: b.actor ?? "admin" }));
    return this.handoffReply(r);
  }
  async leadHandoff(leadId: string): Promise<Reply> {
    this.requireWork();
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    return this.handoffReply(await this.db!.tenantTx(tenantId, (q) => activeHandoff(q, leadId)));
  }
  async handoffs(tenant: string | undefined, statuses?: string[], limit = 50): Promise<Reply> {
    this.requireWork();
    const t = this.tenantFor(tenant);
    if (!t) return fail(422, "validation_failed", "name a tenant with ?tenant=");
    return { status: 200, body: { handoffs: await this.db!.tenantTx(t, (q) => listHandoffs(q, statuses, limit)) } };
  }
  /** take, oncall or release: the actor is a member, or a chat identity a relay vouches for, and must belong to the tenant. */
  async changeHandoff(id: string, op: "take" | "oncall" | "release", actor: unknown): Promise<Reply> {
    const rt = this.requireWork();
    const a = actor as { kind?: string; userId?: string; platform?: string; id?: string } | undefined;
    const valid = a?.kind === "member" ? typeof a.userId === "string" : a?.kind === "chat" ? typeof a.platform === "string" && typeof a.id === "string" : false;
    if (!valid) return fail(422, "validation_failed", "actor must be {kind:'member', userId} or {kind:'chat', platform, id}");
    const tenantId = await this.tenantOfTask(id);
    if (!tenantId) return fail(404, "not_found", "hand-off not found");
    const r = await this.db!.tenantTx(tenantId, async (q): Promise<HandoffResult | "unknown_member"> => {
      const m = await resolveMember(q, a as Parameters<typeof resolveMember>[1]);
      if (!m) return "unknown_member";
      return op === "take" ? takeHandoff(q, rt, tenantId, id, m) : op === "oncall" ? oncallHandoff(q, rt, tenantId, id, m) : releaseHandoff(q, rt, tenantId, id, m);
    });
    return r === "unknown_member" ? fail(403, "unknown_member", "the actor is not a member of this tenant") : this.handoffReply(r);
  }

  async tasks(tenant: string | undefined, f: { status?: string; leadId?: string; assignee?: string; limit?: number }): Promise<Reply> {
    this.requireWork();
    const t = this.tenantFor(tenant);
    if (!t) return fail(422, "validation_failed", "name a tenant with ?tenant=");
    return { status: 200, body: { tasks: await this.db!.tenantTx(t, (q) => listTasks(q, f)) } };
  }
  async escalations(tenant: string | undefined, openOnly: boolean): Promise<Reply> {
    this.requireWork();
    const t = this.tenantFor(tenant);
    if (!t) return fail(422, "validation_failed", "name a tenant with ?tenant=");
    return { status: 200, body: { escalations: await this.db!.tenantTx(t, (q) => listEscalations(q, openOnly)) } };
  }
  async completeTask(taskId: string, actor = "admin"): Promise<Reply> {
    const rt = this.requireWork();
    const tenantId = await this.tenantOfTask(taskId);
    if (!tenantId) return fail(404, "not_found", "task not found");
    const r = await this.db!.tenantTx(tenantId, (q) => completeTask(q, rt, tenantId, taskId, actor));
    return r.status === "ok" ? { status: 200, body: { task: r.task, changed: r.changed } } : r.status === "conflict" ? fail(409, "conflict", r.message) : fail(404, "not_found", "task not found");
  }
  /** `booked` (or `lead_closed`): complete the lead's open tasks (not a hand-off's) and stop its sequences that stop on it. */
  async completeLeadTasks(leadId: string, reason: string, actor = "admin"): Promise<Reply> {
    const rt = this.requireWork();
    if (reason !== "booked" && reason !== "lead_closed") return fail(422, "validation_failed", "reason must be booked or lead_closed");
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const r = await this.db!.tenantTx(tenantId, (q) => completeLeadTasks(q, rt, tenantId, leadId, reason, actor));
    return { status: 200, body: r };
  }

  async enroll(leadId: string, b: { sequence?: string; anchors?: Record<string, string> }): Promise<Reply> {
    const rt = this.requireWork();
    if (!b.sequence) return fail(422, "validation_failed", "name a sequence as key@version");
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const r = await this.db!.tenantTx(tenantId, (q) => insertEnrollment(q, rt, tenantId, leadId, b.sequence!, b.anchors ?? {}, "admin"));
    if (r.status === "unknown_sequence") return fail(404, "unknown_sequence", `no sequence ${b.sequence} (defined: ${[...rt.sequences.keys()].join(", ") || "none"})`);
    if (r.status === "needs_anchor") return fail(422, "validation_failed", r.message);
    if (r.status === "not_found") return fail(404, "not_found", "no such lead");
    this.nudgeRunner();
    return { status: r.status === "enrolled" ? 201 : 200, body: { enrollmentId: r.enrollmentId, ...(r.completed ? { completed: true } : {}) } };
  }
  async enrollments(leadId: string): Promise<Reply> {
    const rt = this.requireWork();
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    return { status: 200, body: { enrollments: await this.db!.tenantTx(tenantId, (q) => listEnrollments(q, rt, leadId)) } };
  }
  async stopEnrollment(leadId: string, enrollmentId: string, reason: string): Promise<Reply> {
    const rt = this.requireWork();
    if (!STOP_REASONS.includes(reason as StopReason)) return fail(422, "validation_failed", `reason must be one of ${STOP_REASONS.join(", ")}`);
    const tenantId = await this.tenantOfLead(leadId);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const ids = await this.db!.tenantTx(tenantId, (q) => stopEnrollments(q, rt, tenantId, [leadId], reason as StopReason, { force: true, enrollmentId, actor: "admin" }));
    return { status: 200, body: { stopped: ids } };
  }
  /** Who owns the conversation: `person` while a hand-off is active, else `agent`. */
  async conversationOwner(leadId: string): Promise<"agent" | "person" | undefined> {
    const tenantId = await this.tenantOfLead(leadId);
    return tenantId && this.db ? this.db.tenantTx(tenantId, (q) => conversationOwner(q, leadId)) : undefined;
  }

  /** Engine mode: the decision timeline of one lead, from events. */
  async leadTimeline(tenantId: string, leadId: string) {
    return this.db ? timeline(this.db, tenantId, leadId) : [];
  }

  private isDup(key: string): { leadId: string; correlationId: string } | undefined {
    const hit = this.dedupe.get(key);
    if (!hit) return undefined;
    if (this.now() - hit.at > ms(this.loaded.config.dedupe.window)) { this.dedupe.delete(key); return undefined; }
    return hit;
  }

  // ---------- ops ----------

  /** Jobs for operators and agents: `state` filters, newest last. Lead data is masked. */
  async jobs(state?: string): Promise<Record<string, unknown>[]> {
    if (this.pgRunner) return (await this.pgRunner.jobs(state)).map((j) => ({ id: j.id, leadId: j.lead_id, destination: j.destination, status: j.status, attempts: j.attempts, nextAt: new Date(j.run_at as string).toISOString(), ...(j.last_error ? { lastError: j.last_error } : {}), ...(j.parked_reason ? { parkedReason: j.parked_reason } : {}) }));
    return this.store.all().filter((j) => !state || j.status === state).map((j) => ({ id: j.id, leadId: j.leadId, destination: j.destination, status: j.status, attempts: j.attempts, nextAt: new Date(j.nextAt).toISOString(), ...(j.lastError ? { lastError: j.lastError } : {}), ...(j.parkedReason ? { parkedReason: j.parkedReason } : {}) }));
  }
  async retryJob(id: string): Promise<{ id: string; status: string } | undefined> {
    if (this.pgRunner) return (await this.pgRunner.retry(id)) ? (void this.pgRunner.tick(), { id, status: "pending" }) : undefined;
    const j = this.runner.retry(id);
    return j ? { id: j.id, status: j.status } : undefined;
  }

  /**
   * Runs every facet probe of every adapter in use. Read probes always run; write probes (which touch the outside
   * system, like a signed test event) run only with `write: true`, and show as skipped otherwise.
   */
  async doctor(opts: { write?: boolean } = {}): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const { config } = this.loaded;
    const pctx = { fetch: this.fetchImpl, now: this.now };
    for (const [name, s] of Object.entries(config.sources)) {
      const a = this.registry.source(s.preset)!;
      for (const p of a.facet.probes) {
        try {
          a.toCanonical({});
          a.flatten({});
          checks.push({ scope: `source:${name}`, probe: p.id, effect: p.effect, green: true });
        } catch (e) {
          checks.push({ scope: `source:${name}`, probe: p.id, effect: p.effect, green: false, detail: (e as Error).message });
        }
      }
    }
    for (const [name, d] of Object.entries(config.destinations)) {
      const a = this.registry.destination(d.kind)!;
      for (const p of a.facet.probes) {
        if (p.effect === "write" && !opts.write) { checks.push({ scope: `destination:${name}`, probe: p.id, effect: p.effect, green: true, skipped: true, detail: "write probe; run doctor with write enabled" }); continue; }
        const impl = a.probes?.[p.id];
        if (!impl) { checks.push({ scope: `destination:${name}`, probe: p.id, effect: p.effect, green: false, detail: "probe declared but not implemented" }); continue; }
        try {
          const r = await impl(this.destCfg(name), pctx);
          checks.push({ scope: `destination:${name}`, probe: p.id, effect: p.effect, green: r.green, ...(r.detail ? { detail: r.detail } : {}) });
        } catch (e) {
          checks.push({ scope: `destination:${name}`, probe: p.id, effect: p.effect, green: false, detail: (e as Error).message });
        }
      }
    }
    for (const [name, u] of Object.entries(config.conversions?.uploaders ?? {})) {
      const a = this.registry.conversionAdapter(u.kind)!;
      for (const p of a.facet.probes) {
        const skip = p.effect === "write" && !opts.write;
        const r = skip ? { green: true, detail: "write probe; run doctor with write enabled" } : await a.probes![p.id]!(u.config, pctx).catch((e: Error) => ({ green: false, detail: e.message }));
        checks.push({ scope: `conversion:${name}`, probe: p.id, effect: p.effect, green: r.green, ...(skip ? { skipped: true } : {}), ...(r.detail ? { detail: r.detail } : {}) });
      }
    }
    for (const [check, l] of this.lookups) checks.push({ scope: `lookup:${check}`, probe: "adapter", effect: "read", green: true, detail: l.adapter.id });
    for (const c of this.campaigns.values()) checks.push({ scope: `campaign:${c.config.id}`, probe: "compile", effect: "read", green: true });
    if (this.db && this.pgRunner) {
      const c = await this.pgRunner.counts();
      let reachable = true;
      try { await this.db.tx((q) => q.query("SELECT 1")); } catch { reachable = false; }
      const behind = reachable ? await pendingMigrations(this.db) : [];
      checks.push({ scope: "engine", probe: "database", effect: "read", green: reachable && behind.length === 0, detail: reachable ? (behind.length ? `migrations not applied: ${behind.join(", ")}` : "reachable, migrations current") : "unreachable" });
      checks.push({ scope: "engine", probe: "queue", effect: "read", green: c.parked === 0, detail: `${c.pending} pending, ${c.running} running, ${c.parked} parked${c.blocked ? `, ${c.blocked} blocked by the send gate` : ""}` });
      const m = config.messaging;
      if (m) {
        const a = this.registry.messagingAdapter(m.adapter);
        checks.push({ scope: "messaging", probe: "adapter", effect: "read", green: !!a, detail: a ? `${a.id} (${a.channels.join(", ")})` : `unknown adapter "${m.adapter}"` });
        if (a?.inbound) checks.push({ scope: "messaging", probe: "inbound", effect: "read", green: !!m.webhookSecret && Object.keys(m.numbers).length > 0, detail: m.webhookSecret ? `${Object.keys(m.numbers).length} number(s) mapped to tenants` : "webhookSecret is not set: every inbound text is refused" });
        if (a?.channels.includes("email")) checks.push({ scope: "messaging", probe: "unsubscribe", effect: "read", green: !!m.unsubscribeSecret && !!m.publicBaseUrl, detail: m.unsubscribeSecret && m.publicBaseUrl ? "links are signed" : "unsubscribeSecret and publicBaseUrl are needed: no email is sent without a way out" });
        for (const t of new Set(Object.values(config.sources).flatMap((s) => (s.tenant ? [s.tenant] : [])))) if (!m.tenants[t]) checks.push({ scope: `messaging:${t}`, probe: "tenant", effect: "read", green: true, detail: "no tenant settings: UTC, quiet hours 20:00-08:00" });
      }
      if (this.work) {
        const w = this.work;
        const tenants = [...new Set(Object.values(config.sources).flatMap((s) => (s.tenant ? [s.tenant] : [])))];
        let open = 0, breached = 0, handoffs = 0;
        for (const t of tenants) {
          const r = await this.db!.tenantTx(t, (q) => q.query<{ open: string; breached: string; handoffs: string }>("SELECT count(*) FILTER (WHERE status='open')::text AS open, count(*) FILTER (WHERE status='open' AND escalation IS NOT NULL)::text AS breached, count(*) FILTER (WHERE status='open' AND kind='handoff')::text AS handoffs FROM tasks"));
          open += Number(r[0]?.open ?? 0); breached += Number(r[0]?.breached ?? 0); handoffs += Number(r[0]?.handoffs ?? 0);
        }
        checks.push({ scope: "engagement", probe: "work", effect: "read", green: true, detail: `${w.sequences.size} sequence(s); ${open} open task(s), ${breached} past their SLA, ${handoffs} hand-off(s) with a person` });
        const noDefault = tenants.filter((t) => !w.cfg.tenants[t]?.defaultAssignee);
        if (Object.keys(w.cfg.repTasks).length && noDefault.length) checks.push({ scope: "engagement", probe: "assignee", effect: "read", green: true, detail: `${noDefault.length} tenant(s) have no defaultAssignee: new rep tasks are unassigned until the SLA grace period moves them to ${w.cfg.sla.fallbackAssignee}` });
      }
      if (this.booking) {
        const b = this.booking;
        const cals = Object.entries(b.cfg.calendars);
        let upcoming = 0, failed = 0;
        for (const t of new Set(cals.map(([, c]) => c.tenant))) {
          const r = await this.db!.tenantTx(t, (q) => q.query<{ upcoming: string; failed: string }>("SELECT count(*) FILTER (WHERE status='booked' AND ends_at > $1::timestamptz)::text AS upcoming, count(*) FILTER (WHERE sync_state='failed')::text AS failed FROM bookings", [new Date(this.now()).toISOString()]));
          upcoming += Number(r[0]?.upcoming ?? 0); failed += Number(r[0]?.failed ?? 0);
        }
        checks.push({ scope: "booking", probe: "calendars", effect: "read", green: failed === 0, detail: `${cals.length} calendar(s), ${upcoming} upcoming booking(s)${b.adapter ? `, outside calendar ${b.cfg.adapter}: ${failed} booking(s) failing to sync` : ", no outside calendar"}` });
      }
    } else {
      const parked = this.store.all().filter((j) => j.status === "parked").length;
      checks.push({ scope: "engine", probe: "spool", effect: "read", green: parked === 0, detail: `${this.store.durable ? "durable spool" : "memory only (a restart loses queued deliveries)"}; ${this.runner.pending} pending, ${parked} parked` });
    }
    return { green: checks.every((c) => c.green), checks };
  }

  /** Stop taking requests, give pending deliveries one last try, report what is left. */
  async shutdown(): Promise<{ undelivered: number; spooled: boolean }> {
    this.draining = true;
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    if (this.pgRunner) {
      const left = await this.pgRunner.drain(ms(this.loaded.config.delivery.drainTimeout));
      await this.db!.close();
      return { undelivered: left, spooled: true };
    }
    const left = await this.runner.drain(ms(this.loaded.config.delivery.drainTimeout));
    for (const j of left) this.log("warn", this.store.durable ? "shutdown.spooled" : "dead_letter", { leadId: j.leadId, destination: j.destination, reason: this.store.durable ? "left in the spool for the next start" : "shutdown before delivery" });
    return { undelivered: left.length, spooled: this.store.durable };
  }

  /** Who is calling: the admin key is an operator, the agent key an agent. Undefined when neither matches. */
  callerOf(headers: Headers): "operator" | "agent" | undefined {
    const got = apiKeyFrom(headers);
    if (!got) return undefined;
    const { adminKey, agentKey } = this.loaded.config.server;
    if (adminKey && safeEqual(got, adminKey)) return "operator";
    if (agentKey && safeEqual(got, agentKey)) return "agent";
    return undefined;
  }
  logAction(name: string, caller: string, status: number): void {
    this.log(status >= 500 ? "error" : "info", "action", { action: name, caller, status });
  }

  adminAuthorized(headers: Headers): boolean {
    const key = this.loaded.config.server.adminKey;
    const got = apiKeyFrom(headers);
    return !!key && !!got && safeEqual(got, key);
  }
}
