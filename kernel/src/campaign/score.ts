import type { CampaignConfig } from "@lead-platform/contracts";
import { evalCondition } from "../condition.js";
import type { CampaignFacts, TraceEvent } from "./facts.js";

export interface ScoreContribution { ruleId: string; points: number; reason: string }

export interface ScoringResult {
  baseScore: number;
  score: number;
  tier: string;
  disqualified?: { id: string; reasonCode: string; severity: "hard" | "soft" };
  contributions: ScoreContribution[];
  enrichment?: { applied: boolean; adjustment: number; confidence: number; enricherId: string; rationale?: string };
  trace: TraceEvent[];
}

export type Rubric = CampaignConfig["scoring"];

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function tierFor(rubric: Rubric, score: number): string {
  const sorted = [...rubric.tiers].sort((a, b) => b.min - a.min);
  return (sorted.find((t) => score >= t.min) ?? sorted[sorted.length - 1]!).id;
}

/** Points rubric: each term's first matching case adds its value; then disqualifiers; then tier. Pure and reproducible. */
export function scoreDeterministic(rubric: Rubric, facts: CampaignFacts): ScoringResult {
  const trace: TraceEvent[] = [];
  const contributions: ScoreContribution[] = [];

  for (const term of rubric.terms) {
    const hit = term.cases.find((c) => evalCondition(c.when, facts));
    const points = hit ? hit.value : term.default;
    trace.push({ stage: "score", id: term.id, outcome: hit ? "match" : "no_match", ...(hit ? { points } : {}) });
    if (hit) contributions.push({ ruleId: term.id, points, reason: hit.reason ?? term.label ?? term.id });
  }
  const raw = contributions.reduce((s, c) => s + c.points, 0);
  const baseScore = clamp(raw, 0, rubric.max);
  if (raw !== baseScore) trace.push({ stage: "score", id: "clamp", outcome: "clamp", detail: `${raw}->${baseScore}` });

  // Hard beats soft; the first of each severity wins (config order is priority).
  let disqualified: ScoringResult["disqualified"];
  for (const dq of rubric.disqualifiers) {
    const hit = evalCondition(dq.when, facts);
    trace.push({ stage: "disqualify", id: dq.id, outcome: hit ? "match" : "no_match", ...(hit ? { detail: dq.reasonCode } : {}) });
    if (hit && (!disqualified || (disqualified.severity === "soft" && dq.severity === "hard"))) {
      disqualified = { id: dq.id, reasonCode: dq.reasonCode, severity: dq.severity };
    }
  }

  const hard = disqualified?.severity === "hard";
  const score = hard ? 0 : baseScore;
  return {
    baseScore,
    score,
    tier: hard ? "disqualified" : tierFor(rubric, score),
    ...(disqualified ? { disqualified } : {}),
    contributions,
    trace,
  };
}
