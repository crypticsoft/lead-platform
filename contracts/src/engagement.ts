import { z } from "zod";

/** ISO 8601 duration, days/hours/minutes only (P1D, PT4H, P2DT30M). */
export const DurationSchema = z.string().regex(/^P(?!$)(\d+D)?(T(?=\d)(\d+H)?(\d+M)?)?$/, "use an ISO 8601 duration such as P1D, PT4H or P2DT30M");

export const STOP_REASONS = ["replied", "booked", "unsubscribed", "lead_closed"] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export const SequenceStepSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  /** A delay after the previous step (or the enrollment), or an offset before an anchor time such as the appointment start. */
  wait: z.union([z.object({ after: DurationSchema }).strict(), z.object({ before: DurationSchema, anchor: z.literal("appointment.start") }).strict()]),
  channel: z.enum(["sms", "email"]),
  /** A key of `messaging.templates`. */
  template: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
  label: z.string().max(80).optional(),
}).strict();

/**
 * A versioned, immutable follow-up sequence (ported from lgas `contracts/schemas/sequence.json`; its fixtures load as they are).
 * Every send still goes through the send gate. A reply always stops it.
 */
export const SequenceDefSchema = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
  version: z.number().int().min(1),
  name: z.string().max(120),
  purpose: z.enum(["appointment_reminder", "no_show_recovery", "nurture", "reactivation", "seasonal"]),
  vertical: z.string().optional(),
  stopOn: z.array(z.enum(STOP_REASONS)).refine((a) => a.includes("replied"), "a reply always stops a sequence: stopOn must include \"replied\""),
  steps: z.array(SequenceStepSchema).min(1).max(20),
}).strict();
export type SequenceDef = z.infer<typeof SequenceDefSchema>;
export type SequenceStep = z.infer<typeof SequenceStepSchema>;

const tierMinutes = z.object({ hot: z.number().int().min(1), warm: z.number().int().min(1), cool: z.number().int().min(1) });

/** Engine mode: rep tasks, the SLA ladder, hand-offs and sequences. */
export const EngagementConfigSchema = z.object({
  /** Sequence definitions, inline. */
  sequences: z.array(SequenceDefSchema).default([]),
  /** A directory of `key@version.json` definitions (lgas fixtures work as they are), relative to the config file. */
  sequenceDir: z.string().optional(),
  /** Enroll a new lead in `key@version` when the campaign routes it to `route`. */
  nurture: z.object({ route: z.string().min(1).default("nurture"), sequence: z.string().regex(/^[a-z0-9][a-z0-9-]+@\d+$/, "use key@version") }).optional(),
  /** Open a rep task for a new lead routed to this destination id. The SLA watch follows it. */
  repTasks: z.record(z.string(), z.object({ kind: z.enum(["call", "review", "follow_up"]), title: z.string().min(1).max(160).optional(), priority: z.enum(["normal", "high", "urgent"]).default("urgent") })).default({}),
  sla: z.object({
    /** Minutes from the lead's arrival to the task's due time, by tier. An unscored lead counts as `cool`. */
    minutes: tierMinutes.default({ hot: 5, warm: 60, cool: 1440 }),
    /** After a breach, how long before the still-open task moves to the default assignee. */
    graceMinutes: tierMinutes.default({ hot: 10, warm: 60, cool: 240 }),
    /** Where a lapsed task goes if the tenant sets no default. */
    fallbackAssignee: z.string().min(1).default("queue:lead-manual-review"),
  }).default({ minutes: { hot: 5, warm: 60, cool: 1440 }, graceMinutes: { hot: 10, warm: 60, cool: 240 }, fallbackAssignee: "queue:lead-manual-review" }),
  /** Per tenant: who a task goes to when it names no one (a member id or `queue:<name>`). */
  tenants: z.record(z.uuid(), z.object({ defaultAssignee: z.string().min(1).optional() })).default({}),
});
export type EngagementConfig = z.infer<typeof EngagementConfigSchema>;

export const HANDOFF_REASONS = ["price_question", "complaint", "no_booking", "not_bookable", "asked_for_person", "other"] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];
export type HandoffStatus = "open" | "taken" | "released";

/** The hand-off as the API shows it (lgas `Handoff`). The task id is the hand-off id: the rep task is the hand-off. */
export interface Handoff {
  id: string;
  leadId: string;
  status: HandoffStatus;
  reason: HandoffReason;
  note: string | null;
  createdAt: string;
  takenAt: string | null;
  releasedAt: string | null;
  takenBy: { userId: string; name: string | null } | null;
  assignedTo: "member" | "on_call" | null;
  taskId: string;
}

export interface Task {
  id: string;
  leadId: string | null;
  kind: string;
  title: string;
  priority: string;
  assignee: string | null;
  status: "open" | "done" | "cancelled";
  dueAt: string | null;
  createdAt: string;
  completedAt: string | null;
  escalation: { breachedAt: string; breachedAssignee: string | null; reassignedTo: string | null; reassignedAt: string | null } | null;
}
