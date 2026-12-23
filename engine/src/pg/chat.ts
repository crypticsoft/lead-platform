import { createHmac, timingSafeEqual } from "node:crypto";
import type { AgentAnswer } from "@lead-platform/contracts";
import { buildReplyPrompt, classifyInbound, flatten, HOLDING_TEXT, MAX_AGENT_STEPS, planReply, REPLY_SYSTEM_PROMPT, replyTools, THREAD_LIMIT } from "@lead-platform/kernel";
import { listBookings } from "./booking.js";
import type { Db, Sql } from "./db.js";
import { backend, deadline, type ReplyRuntime } from "./reply.js";
import { conversationOwner, openHandoff } from "./tasks.js";

/**
 * The SMS reply agent's rules on web chat: the same tools and the same `planReply`, answered in the request. The visitor
 * is the person who just sent the form: intake hands their page a signed, expiring token for that one new lead. Nothing
 * is texted or emailed from here.
 */
export interface ChatLimits { secret: string; ttlMs: number; maxMessages: number }

export const CHAT_AWAY = "Thanks — someone from the team will be in touch shortly.";

const mac = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("base64url");

export function chatToken(c: ChatLimits, tenantId: string, leadId: string, now: number): string {
  const body = `${tenantId}.${leadId}.${now + c.ttlMs}`;
  return `${body}.${mac(c.secret, body)}`;
}

export function readChatToken(c: ChatLimits, token: string, now: number): { tenantId: string; leadId: string } | null {
  const [tenantId, leadId, exp, sig, extra] = token.split(".");
  if (!tenantId || !leadId || !exp || !sig || extra !== undefined) return null;
  const want = Buffer.from(mac(c.secret, `${tenantId}.${leadId}.${exp}`)), got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got) && Number(exp) > now ? { tenantId, leadId } : null;
}

export type ChatResult = { status: "ok"; text: string; handoff: boolean } | { status: "gone" | "busy" | "limit" };

/** An erased lead keeps its row as a tombstone; its conversation is over. */
const open = async (q: Sql, leadId: string) => (await q.query("SELECT 1 FROM leads WHERE id = $1 AND erased_at IS NULL", [leadId])).length > 0;

const say = (q: Sql, tenantId: string, leadId: string, direction: "in" | "out", body: string, at: string) =>
  q.query("INSERT INTO chat_messages (tenant_id, lead_id, direction, body, at) VALUES ($1,$2,$3,$4,$5)", [tenantId, leadId, direction, body, at]);

export async function chat(db: Db, rt: ReplyRuntime, limits: ChatLimits, who: { tenantId: string; leadId: string }, text: string): Promise<ChatResult> {
  const { tenantId, leadId } = who;
  const m = rt.messaging;
  const at = () => new Date(m.now()).toISOString();

  const facts = await db.tenantTx(tenantId, async (q) => {
    await q.query("SELECT 1 FROM leads WHERE id = $1 FOR UPDATE", [leadId]); // one turn at a time
    if (!(await open(q, leadId))) return { stop: "gone" as const };
    const thread = await q.query<{ direction: "in" | "out"; body: string; at: string }>("SELECT direction, body, at FROM chat_messages WHERE lead_id = $1 ORDER BY seq", [leadId]);
    const last = thread[thread.length - 1];
    // An unanswered message younger than a run can last: that run is still going.
    if (last?.direction === "in" && m.now() - new Date(last.at).getTime() < rt.timeoutMs) return { stop: "busy" as const };
    const mine = thread.filter((x) => x.direction === "in");
    if (mine.length >= limits.maxMessages) return { stop: "limit" as const };
    await say(q, tenantId, leadId, "in", text, at());
    if ((await conversationOwner(q, leadId)) === "person") {
      await say(q, tenantId, leadId, "out", CHAT_AWAY, at());
      return { stop: "person" as const };
    }
    const booking = (await listBookings(q, rt.booking, leadId)).find((b) => b.status === "booked" && Date.parse(b.start) > m.now());
    return {
      leadTexts: mine.filter((x) => classifyInbound(x.body) === "reply").length + 1,
      thread: [...thread.slice(-THREAD_LIMIT + 1).map((x) => ({ from: x.direction === "in" ? "lead" as const : "us" as const, at: new Date(x.at).toISOString(), text: x.body })), { from: "lead" as const, at: at(), text }],
      ...(booking ? { booking: { start: booking.start, service: booking.service } } : {}),
    };
  });
  if ("stop" in facts) return facts.stop === "person" ? { status: "ok", text: CHAT_AWAY, handoff: true } : { status: facts.stop! };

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
  // Someone is waiting on the page, so there is no retry: a person takes it.
  const plan = error === undefined
    ? planReply({ ...state, text: answer!.text, ...(answer!.stepsExhausted ? { stepsExhausted: true } : {}) }, { leadTexts: facts.leadTexts, alreadyBooked })
    : { text: CHAT_AWAY, handoff: { reason: "other" as const, note: "the chat agent failed; a person needs to follow up" }, overrides: ["agent_error"] };
  if (error !== undefined) m.log("error", "chat.failed", { leadId, error: flatten(error, 120) });

  return db.tenantTx(tenantId, async (q) => {
    await q.query("SELECT 1 FROM leads WHERE id = $1 FOR UPDATE", [leadId]);
    if (!(await open(q, leadId))) return { status: "gone" as const };
    const person = (await conversationOwner(q, leadId)) === "person";
    // The SMS holding line promises a text; on a page we only promise to be in touch.
    const reply = person || !plan.text || plan.text === HOLDING_TEXT ? CHAT_AWAY : plan.text;
    if (!person && plan.handoff) await openHandoff(q, rt.work, tenantId, leadId, { reason: plan.handoff.reason, note: plan.handoff.note, actor: "agent" });
    await say(q, tenantId, leadId, "out", reply, at());
    await q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,'agent.replied','agent',$3,$4)", [tenantId, leadId, { channel: "web", ...(plan.handoff ? { reason: plan.handoff.reason } : {}), overrides: plan.overrides }, at()]);
    return { status: "ok" as const, text: reply, handoff: person || !!plan.handoff };
  });
}
