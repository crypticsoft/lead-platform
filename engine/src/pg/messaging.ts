import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { DeliverCtx, FetchLike, InboundSms, MessagingAdapter, MessagingConfig, Notification, Outcome, TenantMessaging } from "@lead-platform/contracts";
import { TenantMessagingSchema } from "@lead-platform/contracts";
import {
  classifyInbound, clockSeconds, DEFAULT_RETRY, emergencyExempt, evaluate, helpText, isEmergency, nextAttempt, normalizeEmail, normalizePhone,
  recipientZones, renderTemplate, replyWindowOpen, scrub, stableKeyParts, startText, type ConsentRow, type RetryPolicy, type Verdict,
} from "@lead-platform/kernel";
import type { Db, Row, Sql } from "./db.js";
import { stopEnrollments, type WorkRuntime } from "./enroll.js";
import { addressHash, sendKey } from "./store.js";
import { enqueueSuppression } from "./suppress.js";
import { conversationOwner } from "./tasks.js";

/**
 * The send gate in the engine (ported from lgas `engagement/store.py`, `notifiers/send.py` and `api/sms.py`).
 *
 * A message step is one job (kind `send`) keyed by (lead, step): replaying the trigger reaches the same row, so a step
 * sends at most once. Each time the runner claims the job it re-reads the facts and asks the kernel's gate:
 *   blocked  -> the job parks as `blocked:<reason>` and one `message.blocked` event is written; a later `ensure`
 *               (consent granted, suppression lifted) puts it back to pending
 *   deferred -> the job goes back to pending at the end of quiet hours; no attempt is spent
 *   pending  -> the adapter sends, keyed by sha256(tenant|lead|step); failures retry or park through the kernel's `nextAttempt`
 * The claim is the runner's lease (a crashed worker's job returns when it expires); the provider's idempotency key covers
 * a crash between the provider call and the result. Events carry decisions and ids only, never an address or a text.
 */
export interface MessagingRuntime {
  cfg: MessagingConfig;
  adapter: MessagingAdapter<any>;
  hashSalt: string;
  fetch: FetchLike;
  now: () => number;
  timeoutMs: number;
  policy: RetryPolicy;
  jitter: () => number;
  log: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
  /** Called when the database changed in a way the runner should look at now (a send was queued). */
  nudge?: () => void;
  /** With `engagement` configured: a reply or STOP stops the lead's sequences, and a hand-off keeps the agent out. */
  work?: WorkRuntime;
  /** With `agent` configured: an inbound text queues a `reply` job. */
  agent?: boolean;
  /** Destinations that can be told about an opt-out. */
  suppresses?: (destination: string) => boolean;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function tenantSettings(rt: MessagingRuntime, tenantId: string): TenantMessaging {
  return rt.cfg.tenants[tenantId] ?? TenantMessagingSchema.parse({});
}

interface LeadRow {
  id: string;
  received_at: string;
  reach: { phone?: string; email?: string; firstName?: string; zip?: string };
  fields: Record<string, unknown>;
  phone_hash: string | null;
  email_hash: string | null;
}

export async function loadLead(q: Sql, leadId: string): Promise<LeadRow | undefined> {
  return (await q.query<LeadRow & Row>("SELECT id, received_at, reach, fields, phone_hash, email_hash FROM leads WHERE id = $1", [leadId]))[0];
}

export interface Gate { verdict: Verdict; address?: string; recipientZones: string[] }

/** The facts and the kernel's verdict for one (lead, step, channel) right now. Read only. */
export async function gateFor(q: Sql, rt: MessagingRuntime, tenantId: string, lead: LeadRow, step: string, channel: "sms" | "email" | "call", author?: string): Promise<Gate> {
  // While a person owns the conversation the agent does not text: its reply is blocked, not sent.
  if (author === "agent" && step.startsWith("reply:") && (await conversationOwner(q, lead.id)) === "person") return { verdict: { status: "blocked", reason: "handed_off" }, recipientZones: [] };
  const t = tenantSettings(rt, tenantId);
  const now = rt.now();
  const address = channel === "email" ? normalizeEmail(lead.reach.email) : normalizePhone(lead.reach.phone);
  const hash = channel === "email" ? lead.email_hash : lead.phone_hash;
  let consents: ConsentRow[] = [];
  let suppressed = false;
  if (address && hash) {
    if (channel !== "email") {
      const rows = await q.query<{ type: string; at: string }>(
        `SELECT e.type, e.occurred_at AS at FROM events e JOIN leads l ON l.id = e.lead_id
         WHERE e.tenant_id = $1 AND l.phone_hash = $2 AND e.type IN ('consent.recorded','consent.revoked') AND e.payload->'channels' @> $3::jsonb
         ORDER BY e.occurred_at, e.seq`,
        [tenantId, hash, [channel]],
      );
      consents = rows.map((r) => ({ granted: r.type === "consent.recorded", at: new Date(r.at).getTime() }));
    }
    suppressed = (await q.query("SELECT 1 FROM suppressions WHERE tenant_id = $1 AND channel = $2 AND address_hash = $3", [tenantId, channel, hash])).length > 0;
  }
  const zones = recipientZones(lead.reach.zip, lead.reach.phone, t.serviceAreaZones);
  const inbound = step.startsWith("reply:") ? (await q.query<{ at: string | null }>("SELECT max(received_at) AS at FROM inbound_messages WHERE tenant_id = $1 AND lead_id = $2", [tenantId, lead.id]))[0]?.at : undefined;
  const replyOpen = replyWindowOpen(inbound ? new Date(inbound).getTime() : undefined, now, t.replyWindowMinutes);
  const emergency = emergencyExempt({
    approved: !!t.emergencyExemption, step, channel, receivedAt: new Date(lead.received_at).getTime(), now,
    emergency: isEmergency({ urgency: str(lead.fields.urgency), serviceInterest: str(lead.fields.service_interest) }),
  });
  const verdict = evaluate({
    channel, hasRecipient: !!address, consents, suppressed, now, tz: t.timezone, quietStart: clockSeconds(t.quietHours.start), quietEnd: clockSeconds(t.quietHours.end),
    recipientTzs: zones, quietHoursExempt: replyOpen || emergency, exemption: replyOpen ? "reply_window" : "emergency",
  });
  return { verdict, ...(address ? { address } : {}), recipientZones: zones };
}
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

const ev = (q: Sql, tenantId: string, leadId: string | null, type: string, payload: unknown, at: string) =>
  q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,'engine',$4,$5)", [tenantId, leadId, type, payload, at]);

/** The last `message.*` event of a step: a block or defer is written once per transition, not once per look. */
async function lastStepEvent(q: Sql, leadId: string, step: string): Promise<{ type: string; payload: Record<string, unknown> } | undefined> {
  return (await q.query<{ type: string; payload: Record<string, unknown> }>("SELECT type, payload FROM events WHERE lead_id = $1 AND type LIKE 'message.%' AND payload->>'step' = $2 ORDER BY seq DESC LIMIT 1", [leadId, step]))[0];
}

// ---- ensure and read ----------------------------------------------------------------------------------------------------
export interface EnsureInput { leadId: string; step: string; channel: "sms" | "email" | "call"; template: string; text?: string; data?: Record<string, unknown>; author?: string }
export type EnsureResult =
  | { status: "queued"; id: string; created: boolean; gate: Verdict }
  | { status: "not_found" }
  | { status: "conflict"; message: string };

/**
 * Queue one message step. Idempotent on (lead, step): the same call again reaches the same job. A step that was blocked
 * is put back to pending so the gate looks again (consent may have been granted since). `gate` is what the gate says
 * now, so a caller sees "blocked" at once instead of waiting for the runner.
 */
export async function ensureMessage(db: Db, rt: MessagingRuntime, tenantId: string, i: EnsureInput): Promise<EnsureResult> {
  const at = new Date(rt.now()).toISOString();
  const res = await db.tenantTx(tenantId, async (q): Promise<EnsureResult> => {
    const lead = await loadLead(q, i.leadId);
    if (!lead) return { status: "not_found" };
    if (i.author === "agent" && i.step.startsWith("reply:") && (await conversationOwner(q, i.leadId)) === "person") return { status: "conflict", message: "handed_off: a person owns this conversation until it is released" };
    const key = sendKey(i.leadId, i.step);
    const payload = { leadId: i.leadId, step: i.step, channel: i.channel, template: i.template, ...(i.text ? { text: i.text } : {}), data: i.data ?? {}, ...(i.author ? { author: i.author } : {}) };
    const ins = await q.query<{ id: string }>("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'send',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING RETURNING id", [tenantId, key, key, payload, at]);
    let id = ins[0]?.id;
    if (!id) {
      const cur = (await q.query<{ id: string; status: string; parked_reason: string | null; payload: { channel: string } }>("SELECT id, status, parked_reason, payload FROM jobs WHERE key = $1", [key]))[0]!;
      if (cur.payload.channel !== i.channel) return { status: "conflict", message: `step "${i.step}" already exists on channel ${cur.payload.channel}` };
      id = cur.id;
      if (cur.status === "parked" && cur.parked_reason?.startsWith("blocked:")) await q.query("UPDATE jobs SET status='pending', run_at=$2, parked_reason=NULL, last_error=NULL WHERE id=$1", [id, at]);
    }
    return { status: "queued", id, created: !!ins[0], gate: (await gateFor(q, rt, tenantId, lead, i.step, i.channel, i.author)).verdict };
  });
  if (res.status === "queued") rt.nudge?.();
  return res;
}

export interface MessageState { id: string; leadId: string; step: string; channel: string; status: "pending" | "deferred" | "blocked" | "sending" | "sent" | "failed" | "parked"; reason?: string; deferUntil?: string; attempts: number; providerMessageId?: string; error?: string }

/** The state of a lead's message steps, from the job and its events. No address, no text. */
export async function messageStates(db: Db, tenantId: string, leadId: string): Promise<MessageState[]> {
  return db.tenantTx(tenantId, async (q) => {
    const jobs = await q.query<Row>("SELECT id, status, attempts, run_at, last_error, parked_reason, payload FROM jobs WHERE kind = 'send' AND payload->>'leadId' = $1 ORDER BY seq", [leadId]);
    const out: MessageState[] = [];
    for (const j of jobs) {
      const p = j.payload as { step: string; channel: string };
      const last = await lastStepEvent(q, leadId, p.step);
      const base = { id: j.id as string, leadId, step: p.step, channel: p.channel, attempts: j.attempts as number };
      const reason = (j.parked_reason as string | null)?.startsWith("blocked:") ? (j.parked_reason as string).slice(8) : undefined;
      const sent = j.status === "done" ? (last?.payload.providerMessageId as string | undefined) : undefined;
      const status: MessageState["status"] = j.status === "done" ? "sent" : j.status === "running" ? "sending" : j.status === "parked" ? (reason ? "blocked" : "failed") : (j.last_error as string | null)?.startsWith("deferred:") ? "deferred" : "pending";
      out.push({ ...base, status, ...(reason ? { reason } : {}), ...(status === "deferred" ? { deferUntil: new Date(j.run_at as string).toISOString(), reason: "quiet_hours" } : {}), ...(sent ? { providerMessageId: sent } : {}), ...(j.last_error && status !== "sent" && status !== "deferred" ? { error: j.last_error as string } : {}) });
    }
    return out;
  });
}

// ---- run (called by the runner for a claimed `send` job) -----------------------------------------------------------------
export interface SendJob { id: string; tenant_id: string; key: string; attempts: number; payload: { leadId: string; step: string; channel: "sms" | "email" | "call"; template: string; text?: string; data?: Record<string, unknown>; author?: string } }
export type SendEvent = { type: "sent" | "retry" | "parked" | "deferred" | "blocked"; tenantId: string; leadId: string; step: string; attempts: number; detail?: string };

export async function runSend(db: Db, rt: MessagingRuntime, j: SendJob): Promise<SendEvent> {
  const { leadId, step, channel } = j.payload;
  const tenantId = j.tenant_id;
  const base = { tenantId, leadId, step };
  const at = new Date(rt.now()).toISOString();
  const lead = await db.tenantTx(tenantId, (q) => loadLead(q, leadId));
  const park = async (reason: string, error: string, type: "parked" | "blocked"): Promise<SendEvent> => {
    await db.tenantTx(tenantId, async (q) => {
      await q.query("UPDATE jobs SET status='parked', lease_until=NULL, last_error=$2, parked_reason=$3 WHERE id=$1", [j.id, error, reason]);
      const last = await lastStepEvent(q, leadId, step);
      if (!(last?.type === "message.blocked" && last.payload.reason === error && type === "blocked")) await ev(q, tenantId, lead ? leadId : null, type === "blocked" ? "message.blocked" : "message.failed", { step, channel, ...(type === "blocked" ? { reason: error } : { error, retryable: false, attempts: j.attempts }) }, at);
    });
    return { type, ...base, attempts: j.attempts, detail: error };
  };
  if (!lead) return park("permanent", "lead record no longer exists (deleted or expired)", "parked");

  const gate = await db.tenantTx(tenantId, (q) => gateFor(q, rt, tenantId, lead, step, channel, j.payload.author));
  const v = gate.verdict;
  if (v.status === "blocked") return park(`blocked:${v.reason}`, v.reason!, "blocked");
  if (v.status === "deferred") {
    await db.tenantTx(tenantId, async (q) => {
      await q.query("UPDATE jobs SET status='pending', lease_until=NULL, run_at=$2, last_error=$3 WHERE id=$1", [j.id, new Date(v.deferUntil!).toISOString(), "deferred:quiet_hours"]);
      const last = await lastStepEvent(q, leadId, step);
      if (last?.type !== "message.deferred") await ev(q, tenantId, leadId, "message.deferred", { step, channel, reason: v.reason, until: new Date(v.deferUntil!).toISOString() }, at);
    });
    return { type: "deferred", ...base, attempts: j.attempts, detail: new Date(v.deferUntil!).toISOString() };
  }

  const attempts = j.attempts + 1;
  const t = tenantSettings(rt, tenantId);
  const fail = async (outcome: Extract<Outcome, { ok: false }>): Promise<SendEvent> => {
    const next = nextAttempt(outcome, attempts, rt.policy, rt.jitter());
    await db.tenantTx(tenantId, async (q) => {
      if (next.action === "retry") await q.query("UPDATE jobs SET status='pending', attempts=$2, lease_until=NULL, run_at=$3, last_error=$4 WHERE id=$1", [j.id, attempts, new Date(rt.now() + next.delayMs).toISOString(), outcome.error]);
      else await q.query("UPDATE jobs SET status='parked', attempts=$2, lease_until=NULL, last_error=$3, parked_reason=$4 WHERE id=$1", [j.id, attempts, outcome.error, next.action === "park" ? next.reason : "permanent"]);
      await ev(q, tenantId, leadId, "message.failed", { step, channel, error: outcome.error, retryable: next.action === "retry", attempts }, at);
    });
    return { type: next.action === "retry" ? "retry" : "parked", ...base, attempts, detail: outcome.error };
  };

  const r = lead.reach;
  const secrets = [r.phone, r.email, r.firstName, r.zip].filter((x): x is string => !!x);
  const contact: Notification["contact"] = { ...(r.firstName ? { firstName: r.firstName } : {}), ...(channel === "email" ? (r.email ? { email: r.email } : {}) : r.phone ? { phone: r.phone } : {}) };
  if (channel === "email") {
    // No email without a working way out: the link is signed with the unsubscribe secret, so no secret means no email.
    const url = rt.cfg.unsubscribeSecret ? unsubscribeUrl(rt, tenantId, leadId) : undefined;
    if (!url) return fail({ ok: false, retry: false, error: "no_unsubscribe_url" });
    contact.unsubscribeUrl = url;
  }
  const data = { ...(j.payload.data ?? {}), firstName: r.firstName ?? "", business: t.business };
  const tpl = rt.cfg.templates[j.payload.template];
  const text = j.payload.text ?? (tpl ? renderTemplate(tpl, data) : undefined);
  if (!text && channel === "sms") return fail({ ok: false, retry: false, error: "no_template" });
  const n: Notification = {
    template: j.payload.template, ...(text ? { text } : {}), channel, recipient: leadId, tenantId, data: j.payload.data ?? {}, contact,
    idempotencyKey: sha256(stableKeyParts(tenantId, leadId, step)), ...(rt.cfg.from ? { from: rt.cfg.from } : {}),
  };
  if (v.exemption) await db.tenantTx(tenantId, (q) => ev(q, tenantId, leadId, "message.quiet_hours_exempted", { step, channel, exemption: v.exemption, ...(t.emergencyExemption ? { approvedBy: t.emergencyExemption.approvedBy } : {}) }, at));

  const ctx: DeliverCtx = { idempotencyKey: n.idempotencyKey, fetch: rt.fetch, now: rt.now, signal: AbortSignal.timeout(rt.timeoutMs), timeoutMs: rt.timeoutMs };
  let d;
  try {
    d = await rt.adapter.send(n, ctx, rt.cfg.config);
  } catch (e) {
    return fail({ ok: false, retry: true, error: (e as Error).name === "TimeoutError" ? "timeout" : "notifier_error" });
  }
  if (d.status === "failed") return fail({ ok: false, retry: d.retryable, error: scrub(d.error, secrets) });
  await db.tenantTx(tenantId, async (q) => {
    await q.query("UPDATE jobs SET status='done', attempts=$2, lease_until=NULL, last_error=NULL WHERE id=$1", [j.id, attempts]);
    await ev(q, tenantId, leadId, "message.sent", { step, channel, attempts, ...(d.providerMessageId ? { providerMessageId: d.providerMessageId } : {}) }, at);
  });
  return { type: "sent", ...base, attempts };
}

// ---- inbound sms ---------------------------------------------------------------------------------------------------------
export interface InboundResult { duplicate: boolean; known: boolean; kind?: "stop" | "help" | "start" | "reply"; leadId?: string; reply: string | null; stopped?: boolean; lifted?: boolean; resubscribed?: boolean }

/**
 * A text from a person (ported from lgas `handle_inbound_sms`). Deduped on the carrier's message id in the same
 * transaction as everything it does, so a failure leaves no dedupe row and the carrier's retry is processed.
 *   STOP (STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT): sms suppression + a consent revocation on every lead of that person
 *   HELP / INFO: the reply names the business and the number texted, rates and how to stop
 *   START / UNSTOP: lifts the person's own STOP, and restores consent only if their latest consent is that STOP's revocation
 *   anything else: recorded on the thread; `sms.received` (ids only) tells the agent there is something to answer
 */
export async function handleInboundSms(db: Db, rt: MessagingRuntime, tenantId: string, sms: InboundSms): Promise<InboundResult> {
  const at = new Date(rt.now()).toISOString();
  const phone = normalizePhone(sms.from);
  const hash = phone ? addressHash(rt.hashSalt, tenantId, "phone", phone) : undefined;
  const kind = classifyInbound(sms.body);
  const t = tenantSettings(rt, tenantId);
  const res = await db.tenantTx(tenantId, async (q): Promise<InboundResult> => {
    const lead = hash ? (await q.query<{ id: string }>("SELECT id FROM leads WHERE tenant_id = $1 AND phone_hash = $2 ORDER BY received_at DESC LIMIT 1", [tenantId, hash]))[0] : undefined;
    const fresh = await q.query("INSERT INTO inbound_messages (tenant_id, provider_sid, lead_id, body, received_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, provider_sid) DO NOTHING RETURNING provider_sid", [tenantId, sms.messageId, lead?.id ?? null, sms.body, at]);
    if (!fresh.length) return { duplicate: true, known: !!lead, reply: null };
    const out: InboundResult = { duplicate: false, known: !!lead, kind, reply: null, ...(lead ? { leadId: lead.id } : {}) };
    const all = hash ? await q.query<{ id: string }>("SELECT id FROM leads WHERE tenant_id = $1 AND phone_hash = $2 ORDER BY received_at DESC", [tenantId, hash]) : [];
    if (lead) await ev(q, tenantId, lead.id, "message.received", { kind, providerSid: sms.messageId }, at);
    // Any text from the person stops their sequences before the next step; a STOP is an unsubscribe as well.
    if (rt.work && all.length) {
      const ids = all.map((l) => l.id);
      await stopEnrollments(q, rt.work, tenantId, ids, "replied");
      if (kind === "stop") await stopEnrollments(q, rt.work, tenantId, ids, "unsubscribed");
    }

    if (kind === "stop" && hash) {
      await q.query("INSERT INTO suppressions (tenant_id, address_hash, channel, reason) VALUES ($1,$2,'sms','stop_reply') ON CONFLICT DO NOTHING", [tenantId, hash]);
      for (const l of all) await ev(q, tenantId, l.id, "consent.revoked", { channels: ["sms"], source: "inbound-stop" }, at);
      if (rt.suppresses) await enqueueSuppression(q, tenantId, { action: "created", channel: "sms", reason: "stop_reply", hash, cause: sms.messageId, at }, rt.suppresses);
      out.stopped = true;
    } else if (kind === "help") {
      out.reply = helpText(t.business, sms.to);
    } else if (kind === "start" && hash) {
      const lifted = (await q.query("DELETE FROM suppressions WHERE tenant_id = $1 AND channel = 'sms' AND address_hash = $2 AND reason = 'stop_reply' RETURNING address_hash", [tenantId, hash])).length > 0;
      const latest = (await q.query<{ type: string; payload: { source?: string } }>(
        `SELECT e.type, e.payload FROM events e JOIN leads l ON l.id = e.lead_id WHERE e.tenant_id = $1 AND l.phone_hash = $2 AND e.type IN ('consent.recorded','consent.revoked') AND e.payload->'channels' @> '["sms"]'::jsonb ORDER BY e.occurred_at DESC, e.seq DESC LIMIT 1`, [tenantId, hash]))[0];
      // Restores the consent the STOP revoked. START never creates consent for someone who never gave it.
      const restore = latest?.type === "consent.revoked" && latest.payload.source === "inbound-stop";
      if (restore && lead) await ev(q, tenantId, lead.id, "consent.recorded", { channels: ["sms"], source: "inbound-start" }, at);
      if (lifted && lead) await ev(q, tenantId, lead.id, "suppression.lifted", { channel: "sms", reason: "stop_reply" }, at);
      if (lifted && rt.suppresses) await enqueueSuppression(q, tenantId, { action: "lifted", channel: "sms", reason: "stop_reply", hash, cause: sms.messageId, at }, rt.suppresses);
      out.lifted = lifted;
      out.resubscribed = lifted || restore;
      if (out.resubscribed) out.reply = startText(t.business);
    } else if (kind === "reply" && lead) {
      // ids only: the agent reads the text from the thread (`inbound_messages`), the event never carries it.
      const owner = await conversationOwner(q, lead.id);
      await ev(q, tenantId, lead.id, "sms.received", { providerSid: sms.messageId, owner }, at);
      // In the same commit as the text. While a person owns the conversation the agent has nothing to do.
      if (rt.agent && owner === "agent") {
        await q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'reply',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING", [tenantId, `reply:${sms.messageId}`, `reply:${lead.id}`, { leadId: lead.id, providerSid: sms.messageId }, at]);
      }
    }
    return out;
  });
  if ((rt.agent && res.kind === "reply") || res.kind === "stop" || res.lifted) rt.nudge?.();
  return res;
}

// ---- email unsubscribe ---------------------------------------------------------------------------------------------------
const VERSION = "u1";
const b64 = (b: Buffer) => b.toString("base64url");
const uuidBytes = (u: string) => Buffer.from(u.replace(/-/g, ""), "hex");
const bytesUuid = (b: Buffer) => { const h = b.toString("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
const tag = (secret: string, body: Buffer) => createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${VERSION}.`), body])).digest().subarray(0, 16);

/**
 * Signed per-lead unsubscribe link for email (CAN-SPAM). The token names the tenant and the lead and is signed
 * (HMAC-SHA256, 128-bit tag). It does not expire: the link must keep working, and the worst a leaked link can do is
 * unsubscribe its owner.
 */
export function makeToken(secret: string, tenantId: string, leadId: string): string {
  const body = Buffer.concat([uuidBytes(tenantId), uuidBytes(leadId)]);
  return `${VERSION}.${b64(body)}.${b64(tag(secret, body))}`;
}
export function readToken(secret: string | undefined, token: string): { tenantId: string; leadId: string } | undefined {
  if (!secret || token.length > 200) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return undefined;
  const body = Buffer.from(parts[1]!, "base64url");
  const given = Buffer.from(parts[2]!, "base64url");
  const want = tag(secret, body);
  if (body.length !== 32 || given.length !== want.length || !timingSafeEqual(given, want)) return undefined;
  return { tenantId: bytesUuid(body.subarray(0, 16)), leadId: bytesUuid(body.subarray(16)) };
}
export function unsubscribeUrl(rt: MessagingRuntime, tenantId: string, leadId: string): string | undefined {
  const base = rt.cfg.publicBaseUrl;
  return rt.cfg.unsubscribeSecret && base ? `${base.replace(/\/$/, "")}/v1/unsubscribe/${makeToken(rt.cfg.unsubscribeSecret, tenantId, leadId)}` : undefined;
}

/** The unsubscribe link: an email suppression for the lead's address. Idempotent (a mail client's one-click POST after a human click changes nothing). */
export async function unsubscribeEmail(db: Db, rt: MessagingRuntime, token: string): Promise<boolean> {
  const t = readToken(rt.cfg.unsubscribeSecret, token);
  if (!t) return false;
  const at = new Date(rt.now()).toISOString();
  await db.tenantTx(t.tenantId, async (q) => {
    const lead = await loadLead(q, t.leadId);
    const email = normalizeEmail(lead?.reach.email);
    if (!lead || !email) return;
    const hash = addressHash(rt.hashSalt, t.tenantId, "email", email);
    const ins = await q.query("INSERT INTO suppressions (tenant_id, address_hash, channel, reason) VALUES ($1,$2,'email','unsubscribe') ON CONFLICT DO NOTHING RETURNING address_hash", [t.tenantId, hash]);
    if (ins.length) await ev(q, t.tenantId, lead.id, "message.unsubscribed", { channel: "email" }, at);
    if (ins.length && rt.suppresses) await enqueueSuppression(q, t.tenantId, { action: "created", channel: "email", reason: "unsubscribe", hash, cause: at, at }, rt.suppresses);
    if (rt.work) await stopEnrollments(q, rt.work, t.tenantId, [lead.id], "unsubscribed");
  });
  return true;
}
