import { z } from "zod";

/**
 * The one rule language (plan: "One rule language for both scoring styles").
 *
 * A scoring spec is terms with ordered cases, combined as `weighted` (integer weighted mean of 0-100 values)
 * or `points` (sum of values). All arithmetic is on integers, so results never depend on float summation order.
 * Values that a tenant may change are `$params.<path>` references; a tenant overlay changes parameters only.
 */

/** A reference like "$params.thresholds.hot", or a literal. */
export const ParamRef = z.string().regex(/^\$params\.[A-Za-z0-9_.]+$/);

/** Condition tree. Shape is checked deeply by the kernel's compile step (operators are a closed set). */
export const ConditionSchema = z.record(z.string(), z.unknown());
export type Condition = z.infer<typeof ConditionSchema>;

const IntOrParam = z.union([z.number().int(), ParamRef]);

export const CaseSchema = z.object({
  when: ConditionSchema,
  /** 0-100 in `weighted` specs; points (negative allowed) in `points` specs. */
  value: z.number().int().min(-100).max(100),
  /** Names the rule that decided the outcome (a hard reject), not just the score. */
  hard: z.string().optional(),
  reason: z.string().optional(),
});
export type Case = z.infer<typeof CaseSchema>;

export const TermSchema = z.object({
  id: z.string().min(1),
  /** Printed in the explanation as `<label>=<value/100>`. Defaults to the id. */
  label: z.string().optional(),
  weight: IntOrParam.optional(), // weighted only; defaults to 1
  cases: z.array(CaseSchema),
  default: z.number().int().min(-100).max(100).default(0),
});
export type Term = z.infer<typeof TermSchema>;

export const AdjustmentSchema = z.object({
  id: z.string().min(1),
  when: ConditionSchema,
  value: z.number().int(),
});

export const RouteRuleSchema = z.object({
  id: z.string().min(1),
  when: ConditionSchema.optional(), // absent = always (use for the last rule)
  kind: z.string().min(1),
  queue: z.union([z.string(), ParamRef]),
  manualReview: z.boolean().default(false),
});
export type RouteRule = z.infer<typeof RouteRuleSchema>;

export const ScoringSpecSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*@[1-9][0-9]*$/), // "hvac@1"
  extends: z.string().optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  scoring: z
    .object({
      combine: z.enum(["weighted", "points"]),
      terms: z.array(TermSchema),
      adjustments: z.array(AdjustmentSchema).default([]),
    })
    .optional(),
  /** Tier cut-offs, highest first: the first whose `score >= min` wins. `floor` is the score at or below which a lead is rejected. */
  tiers: z
    .object({
      ladder: z.array(z.object({ tier: z.string(), min: IntOrParam })),
      floor: IntOrParam,
      belowFloor: z.string().default("rejected"),
      between: z.string().default("requalify"),
    })
    .optional(),
  routing: z.array(RouteRuleSchema).optional(),
  flags: z.record(z.string(), ConditionSchema).optional(),
});
export type ScoringSpec = z.infer<typeof ScoringSpecSchema>;
