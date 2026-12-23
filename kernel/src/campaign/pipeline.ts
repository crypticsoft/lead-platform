import type { LeadEnvelope, NormalizedIssue, StandardSchemaV1 } from "@lead-platform/contracts";
import type { CompiledCampaign } from "./compile.js";
import type { CampaignFacts, TraceEvent } from "./facts.js";
import { route, type RoutingDecision } from "./route.js";
import { scoreDeterministic, type ScoringResult } from "./score.js";
import { runValidation, type ValidationDeps, type ValidationResult } from "./validate.js";

/** `advisory` (browser) results are for UX and never bind the server; `authoritative` is stored. */
export type Authority = "advisory" | "authoritative";

export type PipelineResult =
  | { status: "invalid"; authority: Authority; issues: NormalizedIssue[]; trace: TraceEvent[] }
  | { status: "routed"; authority: Authority; lead: LeadEnvelope; facts: CampaignFacts; scoring?: ScoringResult; routing: RoutingDecision; trace: TraceEvent[] };

/** Stage 1: validate. */
export const validateLead = runValidation;

/**
 * Stages 2-3: score and route a validated lead. `enrich` lets the caller fold in an enrichment result computed
 * outside the kernel (a model call) before routing; the kernel never does I/O.
 */
export function decideLead(
  compiled: CompiledCampaign,
  v: Exclude<ValidationResult, { status: "invalid" }>,
  authority: Authority,
  nowMs: number,
  enrich?: (base: ScoringResult) => ScoringResult,
): Extract<PipelineResult, { status: "routed" }> {
  if (v.status === "rejected") {
    const routing = route(compiled.config, { kind: "rejected", reasonCodes: v.reasonCodes }, nowMs);
    return { status: "routed", authority, lead: v.lead, facts: v.facts, routing, trace: [...v.trace, ...routing.trace] };
  }
  const base = scoreDeterministic(compiled.config.scoring, v.facts);
  const scoring = enrich ? enrich(base) : base;
  const routing = route(compiled.config, { kind: "scored", facts: v.facts, scoring, validationReasonCodes: v.reasonCodes }, nowMs);
  return { status: "routed", authority, lead: v.lead, facts: v.facts, scoring, routing, trace: [...v.trace, ...scoring.trace, ...routing.trace] };
}

/** Validate then decide, with no enrichment. */
export async function runLeadPipeline(
  compiled: CompiledCampaign,
  schema: StandardSchemaV1<unknown, LeadEnvelope>,
  candidate: unknown,
  deps: ValidationDeps,
  authority: Authority,
  enrich?: (base: ScoringResult) => ScoringResult,
): Promise<PipelineResult> {
  const v = await runValidation(compiled, schema, candidate, deps);
  if (v.status === "invalid") return { status: "invalid", authority, issues: v.issues, trace: v.trace };
  return decideLead(compiled, v, authority, deps.now(), enrich);
}
