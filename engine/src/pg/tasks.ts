import type { Handoff, HandoffReason, Task } from "@lead-platform/contracts";
import { checkSla, HANDOFF_LABEL, ON_CALL_ASSIGNEE, slaDueAt, slaTier } from "@lead-platform/kernel";
import type { Db, Row, Sql } from "./db.js";
import type { WorkRuntime } from "./enroll.js";
import { stopEnrollments } from "./enroll.js";

/**
 * Rep tasks, hand-offs and the SLA ladder (ported from lgas `engagement/store.py` and `engagement/handoffs.py`, and the
 * workflows' `sla-watch` and `sla-breached`). A hand-off IS a task of kind `handoff`: open while a person owns the
 * conversation, done when it is released. The SLA watch is a job (kind `sla`) at the task's due time; if the task is
 * still open it escalates once, and a second job after the grace period moves a still-open task to the tenant's default
 * assignee once. Events carry ids, kinds and assignees, never the lead's contact data or a hand-off's note.
 */
const ev = (q: Sql, tenantId: string, leadId: string | null, type: string, payload: unknown, at: string, actor = "engine") =>
  q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,$4,$5,$6)", [tenantId, leadId, type, actor, payload, at]);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

interface TaskRow extends Row { id: string; tenant_id: string; lead_id: string | null; kind: string; title: string; priority: string; assignee: string | null; status: "open" | "done" | "cancelled"; due_at: string | null; created_at: string; completed_at: string | null; meta: Record<string, unknown>; escalation: Task["escalation"] }

export const taskOut = (r: TaskRow): Task => ({ id: r.id, leadId: r.lead_id, kind: r.kind, title: r.title, priority: r.priority, assignee: r.assignee, status: r.status, dueAt: iso(r.due_at), createdAt: iso(r.created_at)!, completedAt: iso(r.completed_at), escalation: r.escalation ?? null });

export const slaJobKey = (taskId: string, phase: "due" | "grace") => `sla:${taskId}:${phase}`;

export function defaultAssignee(rt: WorkRuntime, tenantId: string): string | null {
  return rt.cfg.tenants[tenantId]?.defaultAssignee ?? null;
}

export interface NewTask { leadId: string | null; kind: string; title: string; priority?: string; assignee?: string | null; dueAt?: number | undefined; meta?: Record<string, unknown>; actor?: string }

/**
 * Create a task. With a due time it also queues the SLA watch at that time. A task that names no assignee gets the
 * tenant's default, so the first rung (alert the assignee) has someone to reach. Runs in the caller's transaction.
 */
export async function createTask(q: Sql, rt: WorkRuntime, tenantId: string, t: NewTask): Promise<Task> {
  const now = new Date(rt.now()).toISOString();
  const assignee = t.assignee === undefined ? defaultAssignee(rt, tenantId) : t.assignee;
  const r = (await q.query<TaskRow>(
    "INSERT INTO tasks (tenant_id, lead_id, kind, title, priority, assignee, due_at, created_at, meta) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
    [tenantId, t.leadId, t.kind, t.title, t.priority ?? "normal", assignee, t.dueAt ? new Date(t.dueAt).toISOString() : null, now, t.meta ?? {}],
  ))[0]!;
  if (t.dueAt) await q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'sla',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING", [tenantId, slaJobKey(r.id, "due"), `sla:${r.id}`, { taskId: r.id, leadId: t.leadId, phase: "due" }, new Date(t.dueAt).toISOString()]);
  if (t.leadId) await ev(q, tenantId, t.leadId, "task.created", { taskId: r.id, kind: t.kind, ...(t.dueAt ? { dueAt: new Date(t.dueAt).toISOString() } : {}) }, now, t.actor);
  return taskOut(r);
}

export type TaskResult = { status: "ok"; task: Task; changed: boolean } | { status: "not_found" } | { status: "conflict"; message: string };

/** Complete one task. Already done: unchanged. Cancelled: a conflict. */
export async function completeTask(q: Sql, rt: WorkRuntime, tenantId: string, taskId: string, actor: string): Promise<TaskResult> {
  const t = (await q.query<TaskRow>("SELECT * FROM tasks WHERE id = $1 FOR UPDATE", [taskId]))[0];
  if (!t) return { status: "not_found" };
  if (t.status === "done") return { status: "ok", task: taskOut(t), changed: false };
  if (t.status !== "open") return { status: "conflict", message: `task is ${t.status}; it cannot be completed` };
  const at = new Date(rt.now()).toISOString();
  const r = (await q.query<TaskRow>("UPDATE tasks SET status='done', completed_at=$2 WHERE id=$1 RETURNING *", [taskId, at]))[0]!;
  if (t.lead_id) await ev(q, tenantId, t.lead_id, "task.completed", { taskId }, at, actor);
  return { status: "ok", task: taskOut(r), changed: true };
}

/**
 * Complete every open task of the lead except the one a hand-off owns (its release completes that one), and stop the
 * lead's sequences that stop on `reason` ("booked"). Nothing open: an empty list, so a second call changes nothing.
 */
export async function completeLeadTasks(q: Sql, rt: WorkRuntime, tenantId: string, leadId: string, reason: "booked" | "lead_closed", actor: string): Promise<{ completed: string[]; stopped: string[] }> {
  const ids = (await q.query<{ id: string }>("SELECT id FROM tasks WHERE lead_id = $1 AND status = 'open' AND kind <> 'handoff' ORDER BY created_at, id FOR UPDATE", [leadId])).map((r) => r.id);
  const at = new Date(rt.now()).toISOString();
  for (const id of ids) {
    await q.query("UPDATE tasks SET status='done', completed_at=$2 WHERE id=$1", [id, at]);
    await ev(q, tenantId, leadId, "task.completed", { taskId: id, reason }, at, actor);
  }
  const stopped = await stopEnrollments(q, rt, tenantId, [leadId], reason, { actor });
  return { completed: ids, stopped };
}

export async function listTasks(q: Sql, f: { status?: string; leadId?: string; assignee?: string; limit?: number } = {}): Promise<Task[]> {
  const rows = await q.query<TaskRow>("SELECT * FROM tasks WHERE ($1::text IS NULL OR status = $1) AND ($2::uuid IS NULL OR lead_id = $2) AND ($3::text IS NULL OR assignee = $3) ORDER BY created_at DESC, id DESC LIMIT $4", [f.status ?? null, f.leadId ?? null, f.assignee ?? null, f.limit ?? 50]);
  return rows.map(taskOut);
}

/** Tasks that breached their SLA, newest first. `openOnly` keeps those still open. */
export async function listEscalations(q: Sql, openOnly = false, limit = 50): Promise<(Task & { tier: string })[]> {
  const rows = await q.query<TaskRow & { tier: string | null }>("SELECT t.*, l.tier FROM tasks t LEFT JOIN leads l ON l.id = t.lead_id WHERE t.escalation IS NOT NULL AND (NOT $1 OR t.status = 'open') ORDER BY t.created_at DESC, t.id DESC LIMIT $2", [openOnly, limit]);
  return rows.map((r) => ({ ...taskOut(r), tier: slaTier(r.tier) }));
}

// ---- the SLA watch (a claimed `sla` job) -------------------------------------------------------------------------------
export interface SlaJob { id: string; tenant_id: string; payload: { taskId: string; leadId: string | null; phase: "due" | "grace" } }
export type SlaEvent = { type: "none" | "escalated" | "reassigned"; tenantId: string; taskId: string; detail?: string };

export async function runSla(db: Db, rt: WorkRuntime, j: SlaJob): Promise<SlaEvent> {
  const tenantId = j.tenant_id;
  const { taskId, phase } = j.payload;
  return db.tenantTx(tenantId, async (q): Promise<SlaEvent> => {
    const at = new Date(rt.now()).toISOString();
    const done = () => q.query("UPDATE jobs SET status='done', lease_until=NULL WHERE id=$1", [j.id]);
    const t = (await q.query<TaskRow & { tier: string | null }>("SELECT t.*, l.tier FROM tasks t LEFT JOIN leads l ON l.id = t.lead_id WHERE t.id = $1 FOR UPDATE OF t", [taskId]))[0];
    if (!t) { await done(); return { type: "none", tenantId, taskId, detail: "task_gone" }; }
    const tier = slaTier(t.tier);
    const d = checkSla({
      phase, taskOpen: t.status === "open", heldByPerson: t.kind === "handoff" && !!t.meta.assignedTo, escalated: !!t.escalation, reassigned: !!t.escalation?.reassignedAt,
      assignee: t.assignee, defaultAssignee: defaultAssignee(rt, tenantId), fallbackAssignee: rt.cfg.sla.fallbackAssignee,
    });
    if (d.action === "escalate") {
      await q.query("UPDATE tasks SET escalation = $2 WHERE id = $1", [taskId, { breachedAt: at, breachedAssignee: t.assignee, reassignedTo: null, reassignedAt: null }]);
      if (t.lead_id) await ev(q, tenantId, t.lead_id, "sla.breached", { taskId, kind: t.kind, tier, dueAt: iso(t.due_at), assignee: t.assignee }, at);
      const graceAt = new Date(rt.now() + rt.cfg.sla.graceMinutes[tier] * 60_000).toISOString();
      await q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'sla',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING", [tenantId, slaJobKey(taskId, "grace"), `sla:${taskId}`, { taskId, leadId: t.lead_id, phase: "grace" }, graceAt]);
      await done();
      return { type: "escalated", tenantId, taskId };
    }
    if (d.action === "reassign") {
      await q.query("UPDATE tasks SET assignee = $2, escalation = escalation || $3::jsonb WHERE id = $1", [taskId, d.to, { reassignedTo: d.to, reassignedAt: at }]);
      if (t.lead_id) {
        await q.query("UPDATE leads SET owner = $2 WHERE id = $1", [t.lead_id, d.to]);
        await ev(q, tenantId, t.lead_id, "task.reassigned", { taskId, from: t.assignee, to: d.to, reason: "sla_grace" }, at);
      }
      await done();
      return { type: "reassigned", tenantId, taskId, detail: d.to };
    }
    await done();
    return { type: "none", tenantId, taskId, detail: d.reason };
  });
}

// ---- hand-offs -----------------------------------------------------------------------------------------------------------
export type HandoffResult = { status: "ok"; handoff: Handoff; created?: boolean } | { status: "not_found" } | { status: "no_handoff" } | { status: "conflict"; code: "already_taken" | "handoff_closed"; message: string; takenBy?: Handoff["takenBy"] };

const handoffOut = (r: TaskRow): Handoff => {
  const m = r.meta as { reason: HandoffReason; note?: string | null; assignedTo?: "member" | "on_call"; takenBy?: string; takenByName?: string | null; takenAt?: string; releasedAt?: string };
  return {
    id: r.id, taskId: r.id, leadId: r.lead_id!, status: r.status === "done" ? "released" : m.assignedTo ? "taken" : "open", reason: m.reason, note: m.note ?? null,
    createdAt: iso(r.created_at)!, takenAt: m.takenAt ?? null, releasedAt: m.releasedAt ?? null,
    takenBy: m.assignedTo === "member" && m.takenBy ? { userId: m.takenBy, name: m.takenByName ?? null } : null, assignedTo: m.assignedTo ?? null,
  };
};

/** Is a person talking to this lead? The SMS agent stays out while a hand-off is active. */
export async function conversationOwner(q: Sql, leadId: string): Promise<"agent" | "person"> {
  return (await q.query("SELECT 1 FROM tasks WHERE lead_id = $1 AND kind = 'handoff' AND status = 'open'", [leadId])).length ? "person" : "agent";
}

/**
 * Open a hand-off: an urgent rep task due at the lead's tier SLA, followed by the SLA watch (a hand-off nobody takes
 * climbs the ladder). A lead has at most one active hand-off; asking again returns it and writes nothing.
 */
export async function openHandoff(q: Sql, rt: WorkRuntime, tenantId: string, leadId: string, i: { reason: HandoffReason; note?: string | undefined; actor: string }): Promise<HandoffResult> {
  const lead = (await q.query<{ tier: string }>("SELECT tier FROM leads WHERE id = $1 FOR UPDATE", [leadId]))[0]; // concurrent opens queue here
  if (!lead) return { status: "not_found" };
  const cur = (await q.query<TaskRow>("SELECT * FROM tasks WHERE lead_id = $1 AND kind = 'handoff' AND status = 'open'", [leadId]))[0];
  if (cur) return { status: "ok", handoff: handoffOut(cur), created: false };
  const t = await createTask(q, rt, tenantId, { leadId, kind: "handoff", title: `Hand-off: ${HANDOFF_LABEL[i.reason]}. Take over the text conversation`, priority: "urgent", dueAt: slaDueAt(lead.tier, rt.now(), rt.cfg.sla.minutes), meta: { reason: i.reason, note: i.note ?? null, openedBy: i.actor }, actor: i.actor });
  const at = new Date(rt.now()).toISOString();
  await ev(q, tenantId, leadId, "handoff.opened", { handoffId: t.id, reason: i.reason, taskId: t.id, hasNote: !!i.note }, at, i.actor);
  return { status: "ok", handoff: handoffOut((await q.query<TaskRow>("SELECT * FROM tasks WHERE id = $1", [t.id]))[0]!), created: true };
}

export async function activeHandoff(q: Sql, leadId: string): Promise<HandoffResult> {
  const cur = (await q.query<TaskRow>("SELECT * FROM tasks WHERE lead_id = $1 AND kind = 'handoff' AND status = 'open'", [leadId]))[0];
  if (cur) return { status: "ok", handoff: handoffOut(cur) };
  return (await q.query("SELECT 1 FROM leads WHERE id = $1", [leadId])).length ? { status: "no_handoff" } : { status: "not_found" };
}

/** Newest first. Default: the active ones. */
export async function listHandoffs(q: Sql, statuses: string[] = ["open", "taken"], limit = 50): Promise<Handoff[]> {
  const rows = await q.query<TaskRow>("SELECT * FROM tasks WHERE kind = 'handoff' ORDER BY created_at DESC, id DESC LIMIT $1", [Math.max(limit, 200)]);
  return rows.map(handoffOut).filter((h) => statuses.includes(h.status)).slice(0, limit);
}

async function lockedHandoff(q: Sql, id: string): Promise<TaskRow | undefined> {
  return (await q.query<TaskRow>("SELECT * FROM tasks WHERE id = $1 AND kind = 'handoff' FOR UPDATE", [id]))[0];
}
const closed = (): HandoffResult => ({ status: "conflict", code: "handoff_closed", message: "the hand-off was released" });
const view = async (q: Sql, id: string): Promise<Handoff> => handoffOut((await q.query<TaskRow>("SELECT * FROM tasks WHERE id = $1", [id]))[0]!);

/** A member takes it. The same member again changes nothing; another member while one holds it is a conflict; on-call's can be taken. */
export async function takeHandoff(q: Sql, rt: WorkRuntime, tenantId: string, id: string, member: { userId: string; name: string | null }): Promise<HandoffResult> {
  const h = await lockedHandoff(q, id);
  if (!h) return { status: "not_found" };
  if (h.status === "done") return closed();
  const m = h.meta as { assignedTo?: string; takenBy?: string; takenByName?: string | null };
  if (m.assignedTo === "member") {
    if (m.takenBy === member.userId) return { status: "ok", handoff: handoffOut(h) };
    return { status: "conflict", code: "already_taken", message: "another member already took this hand-off", takenBy: { userId: m.takenBy!, name: m.takenByName ?? null } };
  }
  const at = new Date(rt.now()).toISOString();
  await q.query("UPDATE tasks SET assignee = $2, meta = meta || $3::jsonb WHERE id = $1", [id, member.userId, { assignedTo: "member", takenBy: member.userId, takenByName: member.name, takenAt: at }]);
  await ev(q, tenantId, h.lead_id, "handoff.taken", { handoffId: id, userId: member.userId, taskId: id }, at, `user:${member.userId}`);
  return { status: "ok", handoff: await view(q, id) };
}

/** The on-call number holds it: `assignedTo: on_call`, the task goes to `queue:on-call`. Paging is a destination's job (event `handoff.assigned`). */
export async function oncallHandoff(q: Sql, rt: WorkRuntime, tenantId: string, id: string, member: { userId: string }): Promise<HandoffResult> {
  const h = await lockedHandoff(q, id);
  if (!h) return { status: "not_found" };
  if (h.status === "done") return closed();
  if ((h.meta as { assignedTo?: string }).assignedTo === "on_call") return { status: "ok", handoff: handoffOut(h) };
  const at = new Date(rt.now()).toISOString();
  await q.query("UPDATE tasks SET assignee = $2, meta = (meta - 'takenBy' - 'takenByName') || $3::jsonb WHERE id = $1", [id, ON_CALL_ASSIGNEE, { assignedTo: "on_call", takenAt: at }]);
  await ev(q, tenantId, h.lead_id, "handoff.assigned", { handoffId: id, assignedTo: "on_call", by: member.userId, taskId: id }, at, `user:${member.userId}`);
  return { status: "ok", handoff: await view(q, id) };
}

/** The agent owns the conversation again; the task is completed. Already released: unchanged. */
export async function releaseHandoff(q: Sql, rt: WorkRuntime, tenantId: string, id: string, member: { userId: string }): Promise<HandoffResult> {
  const h = await lockedHandoff(q, id);
  if (!h) return { status: "not_found" };
  if (h.status === "done") return { status: "ok", handoff: handoffOut(h) };
  const at = new Date(rt.now()).toISOString();
  await q.query("UPDATE tasks SET status='done', completed_at=$2, meta = meta || $3::jsonb WHERE id = $1", [id, at, { releasedAt: at, releasedBy: member.userId }]);
  await ev(q, tenantId, h.lead_id, "handoff.released", { handoffId: id, by: member.userId, taskId: id }, at, `user:${member.userId}`);
  return { status: "ok", handoff: await view(q, id) };
}

/**
 * Who is acting: a signed-in member acts as themselves; a chat relay names someone by platform identity. Either must be a
 * member of the tenant, else null (the caller answers 403 `unknown_member`).
 */
export async function resolveMember(q: Sql, actor: { kind: "member"; userId: string } | { kind: "chat"; platform: string; id: string }): Promise<{ userId: string; name: string | null } | null> {
  const r = actor.kind === "member"
    ? await q.query<{ id: string; chat_identities: Record<string, unknown> }>("SELECT id, chat_identities FROM members WHERE id::text = $1", [actor.userId])
    : await q.query<{ id: string; chat_identities: Record<string, unknown> }>("SELECT id, chat_identities FROM members WHERE chat_identities->>$1 = $2", [actor.platform, actor.id]);
  const m = r[0];
  return m ? { userId: m.id, name: typeof m.chat_identities.name === "string" ? m.chat_identities.name : null } : null;
}
