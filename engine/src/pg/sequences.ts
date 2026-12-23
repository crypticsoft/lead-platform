import { nextSequenceStep } from "@lead-platform/kernel";
import type { Db } from "./db.js";
import type { EnrollmentJobPayload, WorkRuntime } from "./enroll.js";
import { ensureMessage, type MessagingRuntime } from "./messaging.js";

export interface SequenceJob { id: string; tenant_id: string; payload: EnrollmentJobPayload }
export type SequenceEvent = { type: "sent" | "completed" | "stopped" | "parked"; tenantId: string; leadId: string; sequence: string; index: number; detail?: string };

/**
 * Run one step of an enrollment (ported from the workflows' `run-sequence`): read the enrollment (a reply, booking or
 * unsubscribe has stopped it in the database, which is the only place that knows), queue the step through the same send
 * gate as every other message (`seq:<enrollmentId>:<index>`), then re-queue the job at the next step's time. The step's
 * message is one job per (lead, step), so a crash between the two statements re-runs idempotently.
 */
export async function runSequenceStep(db: Db, mrt: MessagingRuntime | undefined, wrt: WorkRuntime, j: SequenceJob): Promise<SequenceEvent> {
  const tenantId = j.tenant_id;
  const p = j.payload;
  const base = { tenantId, leadId: p.leadId, sequence: p.sequence, index: p.index };
  const at = () => new Date(wrt.now()).toISOString();
  const ev = (q: import("./db.js").Sql, type: string, payload: unknown) => q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,'engine',$4,$5)", [tenantId, p.leadId, type, payload, at()]);
  const park = async (why: string): Promise<SequenceEvent> => {
    await db.tenantTx(tenantId, (q) => q.query("UPDATE jobs SET status='parked', lease_until=NULL, last_error=$2, parked_reason='permanent' WHERE id=$1", [j.id, why]));
    return { type: "parked", ...base, detail: why };
  };
  const live = (await db.tenantTx(tenantId, (q) => q.query<{ payload: EnrollmentJobPayload }>("SELECT payload FROM jobs WHERE id = $1", [j.id])))[0]?.payload;
  if (!live || live.state !== "active") return { type: "stopped", ...base, ...(live?.stopReason ? { detail: live.stopReason } : {}) };
  const def = wrt.sequences.get(p.sequence);
  const step = def?.steps[p.index];
  if (!def || !step) return park(def ? `step ${p.index} does not exist` : `sequence ${p.sequence} is no longer defined`);
  if (!mrt) return park("messaging is not configured");
  if (!mrt.adapter.channels.includes(step.channel)) return park(`adapter "${mrt.adapter.id}" does not send ${step.channel}`);

  const sent = await ensureMessage(db, mrt, tenantId, { leadId: p.leadId, step: `seq:${p.enrollmentId}:${p.index}`, channel: step.channel, template: step.template, data: { channel: step.channel, touch: p.index + 1, sequence: p.sequence, stepId: step.id } });
  if (sent.status === "not_found") {
    await db.tenantTx(tenantId, (q) => q.query("UPDATE jobs SET status='done', lease_until=NULL, payload = payload || $2::jsonb WHERE id=$1", [j.id, { state: "stopped", stopReason: "lead_closed" }]));
    return { type: "stopped", ...base, detail: "lead_closed" };
  }
  if (sent.status === "conflict") return park(sent.message);

  const now = wrt.now();
  return db.tenantTx(tenantId, async (q): Promise<SequenceEvent> => {
    const plan = nextSequenceStep(def, p.index + 1, now, now, p.anchors);
    await ev(q, "sequence.step", { enrollmentId: p.enrollmentId, sequence: p.sequence, index: p.index, stepId: step.id, channel: step.channel, gate: sent.gate.status });
    for (const i of plan.skipped) await ev(q, "sequence.step_skipped", { enrollmentId: p.enrollmentId, sequence: p.sequence, index: i, stepId: def.steps[i]!.id, why: "anchor_passed" });
    // Guarded: a stop that landed while this step was being queued wins.
    if (plan.next) {
      const r = await q.query("UPDATE jobs SET status='pending', lease_until=NULL, run_at=$2, payload = payload || $3::jsonb WHERE id=$1 AND payload->>'state' = 'active'", [j.id, new Date(plan.next.at).toISOString(), { index: plan.next.index, cursor: now }]);
      void r;
      return { type: "sent", ...base };
    }
    await q.query("UPDATE jobs SET status='done', lease_until=NULL, payload = payload || $2::jsonb WHERE id=$1 AND payload->>'state' = 'active'", [j.id, { state: "completed", index: def.steps.length, cursor: now }]);
    await ev(q, "sequence.completed", { enrollmentId: p.enrollmentId, sequence: p.sequence, steps: def.steps.length });
    return { type: "completed", ...base };
  });
}
