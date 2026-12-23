import { createHash } from "node:crypto";
import { actions, type ActionDef } from "@lead-platform/contracts";
import { flatten, LEAD_REF, leadRef, redactConversation, safeAttributes, safeEventFields, type ThreadMessage } from "@lead-platform/kernel";
import type { Engine, Person, Reply } from "./engine.js";

/**
 * Every capability is an action with a contract (`contracts/src/actions.ts`); HTTP (`/v1/actions/:name`) and MCP (`/mcp`) are
 * generated from that one registry, so they cannot drift apart. Ported from the lgas console's actions (lead-slots, lead-reply,
 * handoff-take, lead-conversation, events-recent, ...), whose rules are enforced here for every client:
 *
 * - **Callers.** The admin key is an `operator` (a screen, a CLI, a person's tool). The agent key is an `agent`: reads are
 *   redacted (200 characters a message, the last 5, contact details masked, lead text labelled as the lead's own words, events
 *   as ids and enums), an action that `needsApproval` is refused with 409 `approval_required` (a person approves the exact
 *   text), and a `humanOnly` action (deciding a proposal, taking a hand-off) is refused with 403.
 * - Lead arguments take an id or a ref (`L-3c4d9e1f`); two leads sharing a ref are refused, not guessed.
 * - Every call is logged by name, caller and status, never by its input.
 */
export type Caller = "operator" | "agent";
type Registry = (typeof actions)[number];
type Result = Reply;

const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): Result => ({ status, body: { code, message, ...extra } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Ctx { engine: Engine; caller: Caller }
type Handler = (input: any, c: Ctx) => Promise<Result>;

/** The lead for an id or a ref. The ref is the last 8 hex of the id, found across tenants (an operator concern; the answer is only an id). */
async function resolveLead(engine: Engine, input: string): Promise<{ id: string } | Result> {
  if (UUID.test(input)) return { id: input.toLowerCase() };
  const m = LEAD_REF.exec(input);
  if (!m) return fail(422, "bad_lead_ref", "give a lead id or a ref like L-3c4d9e1f");
  if (!engine.db) return fail(404, "not_found", "leads need engine mode");
  const rows = await engine.db.tx((q) => q.query<{ id: string }>("SELECT id FROM leads WHERE right(replace(id::text, '-', ''), 8) = $1 LIMIT 3", [m[1]!.toLowerCase()]));
  if (!rows.length) return fail(404, "lead_not_found", `no lead has the ref L-${m[1]!.toLowerCase()}`);
  if (rows.length > 1) return fail(409, "ambiguous_ref", `two leads share L-${m[1]!.toLowerCase()}; use the lead id`);
  return { id: rows[0]!.id };
}
const isFail = (r: { id: string } | Result): r is Result => "status" in r;

const withLead = (fn: (id: string, input: any, c: Ctx) => Promise<Result>): Handler => async (input, c) => {
  const l = await resolveLead(c.engine, input.lead);
  return isFail(l) ? l : fn(l.id, input, c);
};

/** A person is named by one lead, or by the phone or email they used. */
async function withPerson(engine: Engine, i: { lead?: string; phone?: string; email?: string; tenant?: string }, fn: (who: Person) => Promise<Result>): Promise<Result> {
  if ([i.lead, i.phone, i.email].filter(Boolean).length !== 1) return fail(422, "validation_failed", "give one of lead, phone or email");
  if (!i.lead) return fn({ ...(i.tenant ? { tenant: i.tenant } : {}), ...(i.phone ? { phone: i.phone } : { email: i.email! }) });
  const l = await resolveLead(engine, i.lead);
  return isFail(l) ? l : fn({ lead: l.id });
}

const hash12 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const ok = (body: unknown, status = 200): Result => ({ status, body: body as Record<string, unknown> });
const passBody = (r: Result, pick?: string): Result => (pick && r.status < 300 && r.body[pick] !== undefined ? ok(r.body[pick]) : r);

async function leadRow(engine: Engine, id: string) {
  const tenantId = await engine.tenantOfLead(id);
  if (!tenantId) return undefined;
  const row = (await engine.db!.tenantTx(tenantId, (q) => q.query<{ id: string; campaign_id: string; source: string; score: number; tier: string; route: string; reasons: string[]; contact: Record<string, unknown>; fields: Record<string, unknown>; received_at: string; documents_used: Record<string, unknown> }>("SELECT id, campaign_id, source, score, tier, route, reasons, contact, fields, received_at, documents_used FROM leads WHERE id = $1", [id])))[0];
  return row ? { tenantId, row } : undefined;
}

const handlers: Record<string, Handler> = {
  "lead.export": async (i, { engine }) => withPerson(engine, i, (who) => engine.exportPerson(who)),
  "lead.erase": async (i, { engine }) => withPerson(engine, i, (who) => engine.erasePerson(who)),

  "intake.describe": async ({ campaignId }, { engine }) => {
    const c = engine.campaigns.get(campaignId);
    return c ? ok({ campaignId, version: c.config.version, jsonSchema: c.agentFieldsJsonSchema }) : fail(404, "not_found", "no such campaign");
  },

  "lead.get": withLead(async (id, _i, { engine, caller }) => {
    const l = await leadRow(engine, id);
    if (!l) return fail(404, "not_found", "no such lead");
    const { row } = l;
    const base = { ref: leadRef(id), leadId: id, campaignId: row.campaign_id, campaignVersion: row.documents_used?.campaign ?? null, source: row.source, score: row.score, tier: row.tier, route: row.route, reasons: row.reasons, receivedAt: new Date(row.received_at).toISOString() };
    return ok(caller === "agent" ? { ...base, attributes: safeAttributes(row.fields) } : { ...base, fields: row.fields, contact: row.contact });
  }),
  "lead.explain": withLead(async (id, _i, { engine }) => {
    const l = await leadRow(engine, id);
    return l ? ok({ ref: leadRef(id), score: l.row.score, tier: l.row.tier, route: l.row.route, reasons: l.row.reasons }) : fail(404, "not_found", "no such lead");
  }),
  "lead.timeline": withLead(async (id, _i, { engine, caller }) => {
    const tenantId = await engine.tenantOfLead(id);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const events = await engine.leadTimeline(tenantId, id);
    return ok({ ref: leadRef(id), events: events.map((e) => (caller === "agent" ? { type: e.type, at: e.at, fields: safeEventFields(e.payload) } : e)) });
  }),
  "lead.search": async (i, { engine }) => {
    const tenantId = engine.tenantFor(i.tenant);
    if (!tenantId || !engine.db) return fail(422, "validation_failed", "name the tenant");
    const since = i.since ? Date.parse(i.since) : undefined;
    if (i.since && !Number.isFinite(since)) return fail(422, "validation_failed", "since must be an ISO time");
    const rows = await engine.db.tenantTx(tenantId, (q) => q.query<{ id: string; campaign_id: string; score: number; tier: string; route: string; received_at: string }>(
      "SELECT id, campaign_id, score, tier, route, received_at FROM leads WHERE ($1::text IS NULL OR tier = $1) AND ($2::text IS NULL OR route = $2) AND ($3::timestamptz IS NULL OR received_at >= $3::timestamptz) ORDER BY received_at DESC LIMIT $4",
      [i.tier ?? null, i.route ?? null, since === undefined ? null : new Date(since).toISOString(), i.limit]));
    return ok({ leads: rows.map((r) => ({ ref: leadRef(r.id), leadId: r.id, campaignId: r.campaign_id, score: r.score, tier: r.tier, route: r.route, receivedAt: new Date(r.received_at).toISOString() })) });
  },
  "lead.conversation": withLead(async (id, _i, { engine, caller }) => {
    const tenantId = await engine.tenantOfLead(id);
    if (!tenantId) return fail(404, "not_found", "no such lead");
    const { inbound, sent, web } = await engine.db!.tenantTx(tenantId, async (q) => ({
      web: await q.query<{ direction: string; body: string; at: string }>("SELECT direction, body, at FROM chat_messages WHERE lead_id = $1 ORDER BY seq DESC LIMIT 50", [id]),
      inbound: await q.query<{ body: string; received_at: string }>("SELECT body, received_at FROM inbound_messages WHERE lead_id = $1 ORDER BY received_at DESC LIMIT 50", [id]),
      sent: await q.query<{ payload: { text?: string; template: string }; run_at: string }>("SELECT payload, run_at FROM jobs WHERE kind = 'send' AND status = 'done' AND payload->>'leadId' = $1 ORDER BY seq DESC LIMIT 50", [id]),
    }));
    const messages: ThreadMessage[] = [
      ...inbound.map((m) => ({ direction: "inbound" as const, at: new Date(m.received_at).toISOString(), text: m.body })),
      ...sent.map((m) => ({ direction: "outbound" as const, at: new Date(m.run_at).toISOString(), text: m.payload.text ?? `[template ${m.payload.template}]` })),
      ...[...web].reverse().map((m) => ({ direction: m.direction === "in" ? "inbound" as const : "outbound" as const, at: new Date(m.at).toISOString(), text: m.body })),
    ];
    const handoff = await engine.leadHandoff(id);
    const h = handoff.status === 200 ? (handoff.body as { id: string; status: string; reason: string }) : null;
    const base = { ref: leadRef(id), owner: (await engine.conversationOwner(id)) ?? "agent", handoff: h ? { id: h.id, status: h.status, reason: h.reason } : null };
    if (caller === "agent") return ok({ ...base, messages: redactConversation(messages), note: "Redacted for the assistant. The full thread is on the lead's screen." });
    return ok({ ...base, messages: [...messages].sort((a, b) => a.at.localeCompare(b.at)) });
  }),

  "outcome.record": withLead(async (id, i, { engine }) => {
    const tenantId = await engine.tenantOfLead(id);
    if (i.at && !Number.isFinite(Date.parse(i.at))) return fail(422, "validation_failed", "at must be an ISO time");
    const r = tenantId ? await engine.recordOutcome(tenantId, id, { kind: i.kind, valueCents: i.valueCents, ...(i.at ? { at: new Date(i.at).toISOString() } : {}), source: "action" }) : undefined;
    return !r || r.status === "not_found" ? fail(404, "not_found", "no such lead") : ok(r);
  }),
  "outcome.report": async (i, { engine }) => engine.outcomeReport(i.tenant, i.since),

  "message.send": withLead(async (id, i, { engine, caller }) => {
    const r = await engine.sendMessage(id, { step: `reply:${hash12(i.body)}`, channel: i.channel, template: "custom", text: i.body, author: caller === "agent" ? "agent" : "person" });
    if (r.status === "not_found") return fail(404, "not_found", "no such lead");
    if (r.status === "conflict") return fail(409, "conflict", r.message);
    if (r.gate.status === "blocked") return fail(409, "send_blocked", `the send gate blocked it: ${r.gate.reason}`, { reason: r.gate.reason });
    return ok({ ref: leadRef(id), messageId: r.id, status: r.gate.status === "pending" ? "queued" : r.gate.status, ...(r.gate.deferUntil ? { deferUntil: new Date(r.gate.deferUntil).toISOString() } : {}) }, 202);
  }),

  "handoff.open": withLead(async (id, i, { engine, caller }) => engine.openHandoff(id, { reason: i.reason, ...(i.note ? { note: i.note } : {}), actor: caller })),
  "handoff.list": async (i, { engine }) => passBody(await engine.handoffs(i.tenant, String(i.status).split(",").filter(Boolean), i.limit)),
  "handoff.take": async (i, { engine }) => engine.changeHandoff(i.handoff, "take", i.actor),
  "handoff.release": async (i, { engine }) => engine.changeHandoff(i.handoff, "release", i.actor),

  "booking.slots": withLead(async (id, i, { engine }) => engine.slots(id, { calendarId: i.calendarId, service: i.service, from: i.from, limit: i.limit })),
  "booking.book": withLead(async (id, i, { engine, caller }) => engine.bookLead(id, { start: i.start, ...(i.calendarId ? { calendarId: i.calendarId } : {}), ...(i.service ? { service: i.service } : {}), ...(i.notes ? { notes: i.notes } : {}) }, caller)),
  "booking.cancel": async (i, { engine, caller }) => engine.cancelBooking(i.booking, i.reason, caller),
  "booking.reschedule": async (i, { engine, caller }) => engine.rescheduleBooking(i.booking, { start: i.start }, caller),

  "document.propose": async (i, { engine, caller }) => engine.proposeChange({ ...(i.tenant ? { tenant: i.tenant } : {}), campaign: i.campaign, ...(i.title ? { title: i.title } : {}) }, caller === "agent" ? "agent" : i.proposedBy ? `member:${i.proposedBy}` : "operator"),
  "proposal.list": async (i, { engine }) => engine.proposalList(i.tenant, i.status),
  "proposal.replay": async (i, { engine }) => engine.proposalReplay(i.documentId, i.windowDays),
  "proposal.decide": async (i, { engine }) => engine.proposalDecide(i.documentId, { decision: i.decision, reason: i.reason, actor: i.actor }),

  "events.subscribe": async (i, { engine, caller }) => {
    const tenantId = engine.tenantFor(i.tenant);
    if (!tenantId || !engine.db) return fail(422, "validation_failed", "name the tenant");
    if (i.cursor !== undefined && !/^\d{1,18}$/.test(i.cursor)) return fail(422, "validation_failed", "cursor must be one from a previous call");
    const types = i.types ? String(i.types).split(",").map((t) => t.trim()).filter(Boolean) : null;
    const rows = await engine.db.tenantTx(tenantId, (q) => q.query<{ id: string; seq: string; type: string; lead_id: string | null; payload: unknown; occurred_at: string }>(
      "SELECT id, seq::text AS seq, type, lead_id, payload, occurred_at FROM events WHERE seq > $1::bigint AND ($2::text[] IS NULL OR type = ANY($2::text[])) ORDER BY seq LIMIT $3", [i.cursor ?? "0", types, i.limit + 1]));
    const page = rows.slice(0, i.limit);
    return ok({
      events: page.map((e) => ({ type: e.type, eventId: e.id, at: new Date(e.occurred_at).toISOString(), ref: e.lead_id ? leadRef(e.lead_id) : null, ...(caller === "agent" ? { fields: safeEventFields(e.payload) } : { leadId: e.lead_id, payload: e.payload }) })),
      cursor: page.length ? page[page.length - 1]!.seq : (i.cursor ?? null), hasMore: rows.length > i.limit,
    });
  },
  "readiness.get": async (i, { engine }) => engine.readiness(i.tenant),
  "monitor.check": async (i, { engine }) => engine.monitorCheck(i.tenant),
  "quality.ledger": async (i, { engine }) => engine.qualityLedger(i.tenant, { by: i.by, windowDays: i.windowDays, minLeads: i.minLeads }),
  "doctor.run": async (i, { engine }) => {
    const r = await engine.doctor({ write: i.write });
    return ok({ green: r.checks.every((c) => c.green), steps: r.checks.map((c) => ({ id: `${c.scope}:${c.probe}`, green: c.green, ...(c.detail ? { detail: flatten(c.detail, 200) } : {}) })) });
  },
  "job.retry": async (i, { engine }) => {
    const r = await engine.retryJob(i.jobId);
    return r ? ok(r) : fail(404, "not_found", "no such parked job");
  },
};

/** The registry entries served as actions and MCP tools. */
export const served = (): Registry[] => actions.filter((a) => (a as ActionDef).transport !== "http") as unknown as Registry[];
export const actionNamed = (name: string): Registry | undefined => served().find((a) => a.name === name);

/** Run one action for a caller. Validation, approval and human-only rules come first; the engine's own rules (consent, roles, slots) after. */
export async function invoke(engine: Engine, name: string, rawInput: unknown, caller: Caller): Promise<Result> {
  const def = actionNamed(name) as ActionDef | undefined;
  if (!def) return fail(404, "unknown_action", `no action ${name}`);
  if (def.planned) return fail(501, "not_implemented", `${name} is planned and not built yet`);
  const parsed = (def.input as { safeParse(v: unknown): { success: true; data: unknown } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }).safeParse(rawInput ?? {});
  if (!parsed.success) return fail(422, "validation_failed", "the input does not validate", { issues: parsed.error.issues.slice(0, 20).map((x) => ({ path: x.path.map(String).join("."), message: x.message })) });
  let result: Result;
  if (caller === "agent" && def.humanOnly) result = fail(403, "human_required", `${name} is for a named person; an agent cannot do it`);
  else if (caller === "agent" && def.needsApproval) result = fail(409, "approval_required", `${name} needs a person to approve the exact call; ask them, then have them do it`);
  else if (!engine.db) result = fail(404, "not_found", "actions need engine mode");
  else {
    const h = handlers[name];
    try { result = h ? await h(parsed.data, { engine, caller }) : fail(501, "not_implemented", `${name} has no handler`); }
    catch (e) { result = fail(409, "unavailable", (e as Error).message.replace(/\s+/g, " ").slice(0, 200)); }
  }
  engine.logAction(name, caller, result.status);
  return result;
}
