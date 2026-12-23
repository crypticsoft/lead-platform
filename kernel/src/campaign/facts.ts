export interface CampaignFacts extends Record<string, unknown> {
  fields: Record<string, unknown>;
  derived: Record<string, unknown>;
  flags: Record<string, boolean>;
}

export type Stage = "validate" | "heuristics" | "score" | "disqualify" | "enrich" | "route" | "policy";

/** Audit trace event. `detail` never holds raw PII: ids, codes and numbers only. */
export interface TraceEvent {
  stage: Stage;
  id: string;
  outcome: "pass" | "fail" | "match" | "no_match" | "skip" | "apply" | "clamp" | "flag";
  detail?: string;
  points?: number;
}
