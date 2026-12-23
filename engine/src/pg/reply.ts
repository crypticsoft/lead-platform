import type { AgentAdapter, AgentAnswer } from "@lead-platform/contracts";
import {
  buildReplyPrompt, classifyInbound, MAX_AGENT_STEPS, flatten, nextAttempt, planReply, REPLY_SYSTEM_PROMPT, replyTools, THREAD_LIMIT,
  type ReplyBackend, type ReplyPlan,
} from "@lead-platform/kernel";
import { book, listBookings, listSlots, type BookingRuntime } from "./booking.js";
import type { Db, Sql } from "./db.js";
import type { WorkRuntime } from "./enroll.js";
import { gateFor, loadLead, sha256, type MessagingRuntime } from "./messaging.js";
import { sendKey } from "./store.js";
import { conversationOwner, openHandoff } from "./tasks.js";

/**
 * One `reply` job answers one inbound text (ported from lgas-workflows `tasks/sms-reply`). The model runs outside any
 * transaction and can only act through the kernel's tools; then the reply (a `send` job), a hand-off and the job's
 * completion are written in one commit, so a crash leaves nothing half done and a second run sends nothing twice.
 * The group is the lead: texts are answered in order.
 */
export interface ReplyRuntime {
  adapter: AgentAdapter<any>;
  config: unknown;
  timeoutMs: number;
  messaging: MessagingRuntime;
  work: WorkRuntime;
  booking: BookingRuntime;
}
export interface ReplyJob { id: string; tenant_id: string; attempts: number; payload: { leadId: string; providerSid: string } }

/** The send step of the answer to one inbound text. */
export const agentStep = (providerSid: string) => `reply:agent:${sha256(providerSid).slice(0, 16)}`;

const LIST_LIMIT = 5;
const iso = (v: unknown) => new Date(v as string).toISOString();

export async function deadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  // The race holds the deadline even for an adapter that ignores the signal.
  const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
  return Promise.race([run(signal), late]);
}

/** The thread, the booking and how long the lead has been texting without a person. Null: nothing to answer. */
async function read(q: Sql, rt: ReplyRuntime, j: ReplyJob) {
  const { leadId, providerSid } = j.payload;
  if (!(await loadLead(q, leadId))) return null;
  if (!(await q.query("SELECT 1 FROM inbound_messages WHERE tenant_id = $1 AND provider_sid = $2", [j.tenant_id, providerSid])).length) return null;
  if ((await conversationOwner(q, leadId)) === "person") return null;
  // A later text has its own job, which reads this one too.
  if ((await q.query("SELECT 1 FROM jobs n, jobs cur WHERE cur.id = $1 AND n.kind = 'reply' AND n.tenant_id = cur.tenant_id AND n.group_key = cur.group_key AND n.seq > cur.seq", [j.id])).length) return null;

  const inbound = await q.query<{ body: string; received_at: string }>("SELECT body, received_at FROM inbound_messages WHERE lead_id = $1 ORDER BY received_at DESC LIMIT $2", [leadId, THREAD_LIMIT]);
  const sent = await q.query<{ payload: { text?: string; template: string }; run_at: string }>("SELECT payload, run_at FROM jobs WHERE kind = 'send' AND status = 'done' AND payload->>'leadId' = $1 ORDER BY seq DESC LIMIT $2", [leadId, THREAD_LIMIT]);
  // A person "last spoke" when they texted, or released a hand-off.
  const person = (await q.query<{ at: string | null }>(
    `SELECT max(at) AS at FROM (
       SELECT run_at AS at FROM jobs WHERE kind = 'send' AND status = 'done' AND payload->>'leadId' = $1::text AND payload->>'author' = 'person'
       UNION ALL SELECT completed_at FROM tasks WHERE lead_id = $1::uuid AND kind = 'handoff' AND status = 'done') p`, [leadId]))[0]?.at;
  const since = person ? new Date(person).getTime() : -Infinity;
  const leadTexts = inbound.filter((m) => new Date(m.received_at).getTime() > since && classifyInbound(m.body) === "reply").length;
  const thread = [
    ...inbound.map((m) => ({ from: "lead" as const, at: iso(m.received_at), text: m.body })),
    ...sent.map((m) => ({ from: "us" as const, at: iso(m.run_at), text: m.payload.text ?? `[automated text: ${m.payload.template}]` })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const booking = (await listBookings(q, rt.booking, leadId)).find((b) => b.status === "booked" && Date.parse(b.start) > rt.messaging.now());
  return { leadTexts, thread, ...(booking ? { booking: { start: booking.start, service: booking.service } } : {}) };
}

export function backend(db: Db, rt: ReplyRuntime, tenantId: string, leadId: string, running: () => boolean): ReplyBackend {
  // An adapter that outlived its run (it ignored the timeout) must not book anything.
  const check = () => { if (!running()) throw new Error("the run is over"); };
  return {
    async listTimes() {
      check();
      const r = await db.tenantTx(tenantId, (q) => listSlots(q, rt.booking, tenantId, leadId, { limit: LIST_LIMIT }));
      if (r.status === "ok") return { status: "ok", slots: r.slots };
      return r.code === "not_bookable" ? { status: "not_bookable", reason: r.message } : { status: "error", message: r.code };
    },
    async book(start) {
      check();
      const r = await db.tenantTx(tenantId, (q) => book(q, rt.booking, tenantId, leadId, { start, actor: "agent" }));
      if (r.status === "ok") return { status: "ok" };
      if (r.code === "slot_taken" || r.code === "slot_unavailable") return { status: "slot_taken" };
      return r.code === "not_bookable" ? { status: "not_bookable", reason: r.message } : { status: "error", message: r.code };
    },
  };
}

const event = (q: Sql, tenantId: string, leadId: string, type: string, payload: unknown, at: string) =>
  q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,'agent',$4,$5)", [tenantId, leadId, type, payload, at]);
const finish = (q: Sql, id: string) => q.query("UPDATE jobs SET status='done', attempts=attempts+1, lease_until=NULL, last_error=NULL WHERE id=$1", [id]);

/** Queue the planned text and open the planned hand-off. The caller's transaction also completes the job. */
async function write(q: Sql, rt: ReplyRuntime, j: ReplyJob, plan: ReplyPlan): Promise<void> {
  const tenantId = j.tenant_id;
  const { leadId, providerSid } = j.payload;
  const at = new Date(rt.messaging.now()).toISOString();
  await q.query("SELECT 1 FROM leads WHERE id = $1 FOR UPDATE", [leadId]); // hand-offs queue on the same row
  // A person took over while the agent worked: say nothing.
  if ((await conversationOwner(q, leadId)) === "person") return;
  const lead = (await loadLead(q, leadId))!;
  const step = agentStep(providerSid);
  let handoff = plan.handoff;
  let blocked: string | undefined;
  if (plan.text) {
    // With a hand-off the text is the goodbye before it, so the gate must not hold it back as an agent reply.
    const author = handoff ? "agent_handoff" : "agent";
    const v = (await gateFor(q, rt.messaging, tenantId, lead, step, "sms", author)).verdict;
    if (v.status === "pending") {
      const key = sendKey(leadId, step);
      await q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'send',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING", [tenantId, key, key, { leadId, step, channel: "sms", template: "custom", text: plan.text, data: {}, author }, at]);
    } else {
      blocked = v.status === "deferred" ? "quiet_hours" : v.reason!;
      // A reply is not held for the morning: a person follows up. Someone who opted out is left alone.
      handoff = v.status === "deferred" ? handoff ?? { reason: "other", note: "reply blocked by quiet hours" } : null;
      await event(q, tenantId, leadId, "message.blocked", { step, channel: "sms", reason: blocked }, at);
    }
  }
  if (handoff) await openHandoff(q, rt.work, tenantId, leadId, { reason: handoff.reason, note: handoff.note, actor: "agent" });
  await event(q, tenantId, leadId, "agent.replied", { providerSid, sent: !!plan.text && !blocked, ...(handoff ? { reason: handoff.reason } : {}), overrides: plan.overrides }, at);
}

export async function runReply(db: Db, rt: ReplyRuntime, j: ReplyJob): Promise<void> {
  const tenantId = j.tenant_id;
  const { leadId } = j.payload;
  const m = rt.messaging;
  const facts = await db.tenantTx(tenantId, (q) => read(q, rt, j));
  if (!facts) return void (await db.tenantTx(tenantId, (q) => finish(q, j.id)));

  const alreadyBooked = !!facts.booking;
  let running = true;
  const { tools, state } = replyTools(backend(db, rt, tenantId, leadId, () => running), alreadyBooked);
  let answer: AgentAnswer | undefined;
  let error: string | undefined;
  try {
    answer = await deadline(rt.timeoutMs, (signal) =>
      rt.adapter.respond({ system: REPLY_SYSTEM_PROMPT, prompt: buildReplyPrompt(facts), tools, maxSteps: MAX_AGENT_STEPS }, { fetch: m.fetch, now: m.now, signal }, rt.config));
  } catch (e) {
    error = (e as Error).message;
  } finally {
    running = false;
  }
  error ??= state.failure ?? undefined;

  if (error !== undefined) {
    const attempts = j.attempts + 1;
    const next = nextAttempt({ ok: false, retry: true, error }, attempts, m.policy, m.jitter());
    await db.tenantTx(tenantId, async (q) => {
      if (next.action === "retry") {
        await q.query("UPDATE jobs SET status='pending', attempts=$2, lease_until=NULL, run_at=$3, last_error=$4 WHERE id=$1", [j.id, attempts, new Date(m.now() + next.delayMs).toISOString(), "agent_error"]);
        return;
      }
      // Out of tries: the lead still gets an answer, from a person. Parked for `job.retry`; only this lead's replies wait.
      await q.query("UPDATE jobs SET status='parked', attempts=$2, lease_until=NULL, last_error='agent_error', parked_reason=$3 WHERE id=$1", [j.id, attempts, next.action === "park" ? next.reason : "permanent"]);
      await openHandoff(q, rt.work, tenantId, leadId, { reason: "other", note: "the SMS agent failed; a person needs to answer this text", actor: "agent" });
    });
    // A provider's error text can echo the prompt, so only its length-capped, contact-free head is logged.
    m.log(next.action === "retry" ? "warn" : "error", next.action === "retry" ? "reply.retry" : "dead_letter", { leadId, attempts, error: flatten(error, 120) });
    return;
  }

  const plan = planReply({ ...state, text: answer!.text, ...(answer!.stepsExhausted ? { stepsExhausted: true } : {}) }, { leadTexts: facts.leadTexts, alreadyBooked });
  await db.tenantTx(tenantId, async (q) => {
    await write(q, rt, j, plan);
    await finish(q, j.id);
  });
  m.log("info", "reply.done", { leadId, booked: !!state.booked, ...(plan.handoff ? { handoff: plan.handoff.reason } : {}), overrides: plan.overrides });
  m.nudge?.();
}
