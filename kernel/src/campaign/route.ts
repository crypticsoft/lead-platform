import type { CampaignConfig, Destination, SlaTier } from "@lead-platform/contracts";
import { evalCondition } from "../condition.js";
import type { CampaignFacts, TraceEvent } from "./facts.js";
import type { ScoringResult } from "./score.js";

export interface RoutingDecision {
  destination: Destination;
  sla?: SlaTier;
  /** ISO timestamp the first response is due (business-hours calendars are resolved by the engine). */
  respondBy?: string;
  reasonCodes: string[];
  ruleId: string;
  trace: TraceEvent[];
}

export type RouteInput =
  | { kind: "rejected"; reasonCodes: string[] }
  | { kind: "scored"; facts: CampaignFacts; scoring: ScoringResult; validationReasonCodes: string[] };

/**
 * Fixed precedence, then config rules (first match), then the fallback:
 *   1 validation rejected -> reject (VAL_*)   2 hard disqualifier -> reject (DQ_*)   3 soft disqualifier -> manual review
 *   4 bot-ish flags -> manual review          5 campaign rules, first match (RT_*)   6 fallback (RT_FALLBACK)
 */
export function route(config: CampaignConfig, input: RouteInput, nowMs: number): RoutingDecision {
  const dests = new Map(config.routing.destinations.map((d) => [d.id, d]));
  const byKind = (k: Destination["kind"]) => config.routing.destinations.find((d) => d.kind === k)!;
  const trace: TraceEvent[] = [];

  const decide = (d: Destination, ruleId: string, reasonCodes: string[]): RoutingDecision => {
    trace.push({ stage: "route", id: ruleId, outcome: "match", detail: `${d.id} ${reasonCodes.join(",")}` });
    const sla = d.slaTier ? config.sla.find((s) => s.id === d.slaTier) : undefined;
    return {
      destination: d,
      reasonCodes,
      ruleId,
      trace,
      ...(sla ? { sla, respondBy: new Date(nowMs + sla.firstResponseMinutes * 60_000).toISOString() } : {}),
    };
  };

  if (input.kind === "rejected") return decide(byKind("reject"), "builtin:validation_reject", input.reasonCodes);

  const { facts, scoring } = input;
  if (scoring.disqualified?.severity === "hard") return decide(byKind("reject"), `builtin:dq:${scoring.disqualified.id}`, [scoring.disqualified.reasonCode]);
  if (scoring.disqualified?.severity === "soft") return decide(byKind("manual_review"), `builtin:dq:${scoring.disqualified.id}`, [scoring.disqualified.reasonCode]);
  if (facts.flags.fast_fill || facts.flags.clock_skew) {
    return decide(byKind("manual_review"), "builtin:bot_signal", input.validationReasonCodes.length ? input.validationReasonCodes : ["VAL_BOT_SIGNAL"]);
  }

  // Rules see score, tier and confidence as derived facts.
  const routed: CampaignFacts = { ...facts, derived: { ...facts.derived, score: scoring.score, tier: scoring.tier, confidence: scoring.enrichment?.confidence } };
  for (const rule of config.routing.rules) {
    if (evalCondition(rule.when, routed)) return decide(dests.get(rule.destination)!, rule.id, [rule.reasonCode]);
    trace.push({ stage: "route", id: rule.id, outcome: "no_match" });
  }
  return decide(dests.get(config.routing.fallback)!, "builtin:fallback", ["RT_FALLBACK"]);
}
