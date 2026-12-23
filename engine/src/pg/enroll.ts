import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SequenceDefSchema, type EngagementConfig, type SequenceDef, type StopReason } from "@lead-platform/contracts";
import { nextSequenceStep, sequenceRef, stopsSequence, type Anchors } from "@lead-platform/kernel";
import type { Sql } from "./db.js";

/**
 * Sequences, tasks and the SLA ladder at runtime. A sequence enrollment is one job (kind `sequence`): it carries the
 * next step's index and runs at that step's time, sends it through the send gate, then re-queues itself for the one
 * after. Its state lives in the job payload (`active`, `stopped`, `completed`); a reply stops it before its next step.
 */
export interface WorkRuntime {
  cfg: EngagementConfig;
  sequences: Map<string, SequenceDef>;
  now: () => number;
  log: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
  nudge?: () => void;
}

/** Inline definitions plus every `*.json` in `sequenceDir`, keyed `key@version`. Throws one error listing every problem. */
export function loadSequences(cfg: EngagementConfig, dir: string): Map<string, SequenceDef> {
  const out = new Map<string, SequenceDef>();
  const problems: string[] = [];
  const add = (def: SequenceDef, where: string) => {
    const ref = sequenceRef(def);
    if (out.has(ref)) problems.push(`${where}: sequence ${ref} is defined twice`);
    else out.set(ref, def);
  };
  cfg.sequences.forEach((d, i) => add(d, `engagement.sequences[${i}]`));
  if (cfg.sequenceDir) {
    const d = resolve(dir, cfg.sequenceDir);
    let files: string[] = [];
    try { files = readdirSync(d).filter((f) => f.endsWith(".json")).sort(); } catch { problems.push(`engagement.sequenceDir: cannot read ${d}`); }
    for (const f of files) {
      const r = SequenceDefSchema.safeParse(JSON.parse(readFileSync(resolve(d, f), "utf8")));
      if (!r.success) problems.push(`${f}: ${r.error.issues.map((i) => `${i.path.join(".") || "sequence"}: ${i.message}`).join("; ")}`);
      else add(r.data, f);
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
  return out;
}

export interface EnrollmentJobPayload {
  leadId: string;
  enrollmentId: string;
  sequence: string;
  index: number;
  /** Where `after` delays count from: the enrollment, then each step as it ran. */
  cursor: number;
  anchors: Anchors;
  state: "active" | "stopped" | "completed";
  stopReason?: string;
}

const ev = (q: Sql, tenantId: string, leadId: string, type: string, payload: unknown, at: string, actor = "engine") =>
  q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,$4,$5,$6)", [tenantId, leadId, type, actor, payload, at]);

export type EnrollResult = { status: "enrolled" | "exists"; enrollmentId: string; completed?: boolean } | { status: "unknown_sequence" } | { status: "not_found" } | { status: "needs_anchor"; message: string };

/**
 * Enroll a lead in `key@version`. At most one active enrollment per (lead, sequence): enrolling again returns it.
 * Runs inside the caller's transaction, so intake can enroll in the same commit as the lead.
 */
export async function insertEnrollment(q: Sql, rt: WorkRuntime, tenantId: string, leadId: string, ref: string, anchors: Anchors = {}, actor = "engine"): Promise<EnrollResult> {
  const def = rt.sequences.get(ref);
  if (!def) return { status: "unknown_sequence" };
  if (!(await q.query("SELECT 1 FROM leads WHERE id = $1", [leadId])).length) return { status: "not_found" };
  await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`enroll:${leadId}:${ref}`]);
  const cur = (await q.query<{ payload: EnrollmentJobPayload }>("SELECT payload FROM jobs WHERE tenant_id = $1 AND kind = 'sequence' AND payload->>'leadId' = $2 AND payload->>'sequence' = $3 AND payload->>'state' = 'active' LIMIT 1", [tenantId, leadId, ref]))[0];
  if (cur) return { status: "exists", enrollmentId: cur.payload.enrollmentId };
  const now = rt.now();
  const at = new Date(now).toISOString();
  let plan;
  try { plan = nextSequenceStep(def, 0, now, now, anchors); } catch (e) { return { status: "needs_anchor", message: (e as Error).message }; }
  const enrollmentId = crypto.randomUUID();
  const payload: EnrollmentJobPayload = { leadId, enrollmentId, sequence: ref, index: plan.next?.index ?? def.steps.length, cursor: now, anchors, state: plan.next ? "active" : "completed" };
  await q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at, status) VALUES ($1,$2,'sequence',$3,$4,$5,$6)", [tenantId, `seq:${enrollmentId}`, `seq:${enrollmentId}`, payload, new Date(plan.next?.at ?? now).toISOString(), plan.next ? "pending" : "done"]);
  await ev(q, tenantId, leadId, "sequence.enrolled", { enrollmentId, sequence: ref }, at, actor);
  for (const i of plan.skipped) await ev(q, tenantId, leadId, "sequence.step_skipped", { enrollmentId, sequence: ref, index: i, stepId: def.steps[i]!.id, why: "anchor_passed" }, at);
  if (!plan.next) await ev(q, tenantId, leadId, "sequence.completed", { enrollmentId, sequence: ref, steps: 0 }, at);
  return { status: "enrolled", enrollmentId, completed: !plan.next };
}

/**
 * Stop the active enrollments of these leads whose sequence stops on `reason` (`force` stops them whatever they say: an
 * operator's call). A step already queued but not yet sent is cancelled, so a reply stops a sequence even between its
 * queueing and its send. One `sequence.stopped` event each. Returns the enrollment ids stopped.
 */
export async function stopEnrollments(q: Sql, rt: WorkRuntime, tenantId: string, leadIds: string[], reason: StopReason, opts: { force?: boolean; enrollmentId?: string; actor?: string } = {}): Promise<string[]> {
  if (!leadIds.length) return [];
  const at = new Date(rt.now()).toISOString();
  const rows = await q.query<{ id: string; payload: EnrollmentJobPayload }>("SELECT id, payload FROM jobs WHERE tenant_id = $1 AND kind = 'sequence' AND payload->>'state' = 'active' AND payload->>'leadId' = ANY($2::text[]) FOR UPDATE", [tenantId, leadIds]);
  const stopped: string[] = [];
  for (const r of rows) {
    const p = r.payload;
    if (opts.enrollmentId && p.enrollmentId !== opts.enrollmentId) continue;
    const def = rt.sequences.get(p.sequence);
    if (!opts.force && def && !stopsSequence(def, reason)) continue;
    await q.query("UPDATE jobs SET status='done', lease_until=NULL, payload = payload || $2::jsonb WHERE id = $1", [r.id, { state: "stopped", stopReason: reason }]);
    await q.query("UPDATE jobs SET status='parked', lease_until=NULL, parked_reason='blocked:sequence_stopped' WHERE tenant_id = $1 AND kind = 'send' AND status = 'pending' AND key LIKE $2", [tenantId, `msg:${p.leadId}:seq:${p.enrollmentId}:%`]);
    await ev(q, tenantId, p.leadId, "sequence.stopped", { enrollmentId: p.enrollmentId, sequence: p.sequence, reason }, at, opts.actor);
    stopped.push(p.enrollmentId);
  }
  return stopped;
}

export interface EnrollmentView { id: string; leadId: string; sequence: string; status: "active" | "stopped" | "completed"; nextStep: number; steps: number; nextAt: string | null; stopReason?: string }

export async function listEnrollments(q: Sql, rt: WorkRuntime, leadId: string): Promise<EnrollmentView[]> {
  const rows = await q.query<{ run_at: string; payload: EnrollmentJobPayload }>("SELECT run_at, payload FROM jobs WHERE kind = 'sequence' AND payload->>'leadId' = $1 ORDER BY seq", [leadId]);
  return rows.map(({ run_at, payload: p }) => ({
    id: p.enrollmentId, leadId: p.leadId, sequence: p.sequence, status: p.state, nextStep: p.index, steps: rt.sequences.get(p.sequence)?.steps.length ?? 0,
    nextAt: p.state === "active" ? new Date(run_at).toISOString() : null, ...(p.stopReason ? { stopReason: p.stopReason } : {}),
  }));
}
