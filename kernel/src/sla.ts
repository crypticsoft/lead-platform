/** The SLA ladder and who takes a lapsed task (ported from lgas `engagement/store.py` and the workflows' `sla-watch`, `sla-breached`). */
export type Tier = "hot" | "warm" | "cool";
export const DEFAULT_SLA_MINUTES: Record<Tier, number> = { hot: 5, warm: 60, cool: 1440 };
export const DEFAULT_GRACE_MINUTES: Record<Tier, number> = { hot: 10, warm: 60, cool: 240 };

/** An unscored, requalify or rejected lead escalates as the lowest tier, as in lgas `lead.sla_breached`. */
export const slaTier = (tier: string | null | undefined): Tier => (tier === "hot" || tier === "warm" ? tier : "cool");

export const slaDueAt = (tier: string | null | undefined, nowMs: number, minutes: Record<Tier, number> = DEFAULT_SLA_MINUTES): number => nowMs + minutes[slaTier(tier)] * 60_000;

export interface SlaFacts {
  /** `due`: the watch fires at the due time. `grace`: it fires again after the breach. */
  phase: "due" | "grace";
  taskOpen: boolean;
  /** The task is a hand-off's, and a member or the on-call number has taken it: someone owns it. */
  heldByPerson: boolean;
  /** Already escalated, and whether it was already reassigned (each happens at most once per task). */
  escalated: boolean;
  reassigned: boolean;
  /** Who holds the task now (the one who let it lapse). */
  assignee: string | null;
  defaultAssignee?: string | null;
  fallbackAssignee: string;
}
export type SlaDecision =
  | { action: "none"; reason: "done" | "held_by_person" | "already_escalated" | "already_reassigned" | "not_escalated" }
  | { action: "escalate" }
  | { action: "reassign"; to: string };

/**
 * What the SLA watch does when it fires. At the due time an open task escalates once. After the grace period a task that
 * is still open moves to the tenant's default assignee, unless that is the one who let it lapse (then the fallback queue),
 * once. A closed task, or a hand-off a person took, ends the ladder.
 */
export function checkSla(f: SlaFacts): SlaDecision {
  if (!f.taskOpen) return { action: "none", reason: "done" };
  if (f.heldByPerson) return { action: "none", reason: "held_by_person" };
  if (f.phase === "due") return f.escalated ? { action: "none", reason: "already_escalated" } : { action: "escalate" };
  if (!f.escalated) return { action: "none", reason: "not_escalated" };
  if (f.reassigned) return { action: "none", reason: "already_reassigned" };
  const d = f.defaultAssignee;
  return { action: "reassign", to: d && d !== f.assignee ? d : f.fallbackAssignee };
}

export const HANDOFF_LABEL: Record<string, string> = {
  price_question: "price question", complaint: "complaint", no_booking: "could not book",
  not_bookable: "service the agent does not book", asked_for_person: "asked for a person", other: "other",
};
/** The rep task of an active hand-off while the on-call number holds it. */
export const ON_CALL_ASSIGNEE = "queue:on-call";
