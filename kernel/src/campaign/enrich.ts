import { z } from "zod";
import type { CampaignConfig } from "@lead-platform/contracts";
import type { CampaignFacts, TraceEvent } from "./facts.js";
import { clamp, tierFor, type ScoringResult } from "./score.js";

/** What an enricher may see. Built only by `minimizeForEnrichment`. */
export interface MinimizedLead {
  campaignId: string;
  vertical: string;
  fields: Record<string, unknown>; // allow-listed, pii: none only
  derived: Record<string, unknown>;
  deterministic: { score: number; tier: string; maxScore: number };
}

export const EnrichmentOutputSchema = z.object({
  adjustment: z.number().finite(),
  confidence: z.number().min(0).max(1),
  rationale: z.string().max(280),
  signals: z.array(z.string().max(60)).max(10).default([]),
});
export type EnrichmentOutput = z.output<typeof EnrichmentOutputSchema>;

export function minimizeForEnrichment(config: CampaignConfig, facts: CampaignFacts, base: ScoringResult): MinimizedLead {
  const allowed = new Set(config.scoring.enrichment?.allowedFields ?? []);
  const fields: Record<string, unknown> = {};
  for (const f of config.fields) {
    // Double gate: the allow-list and the pii classification (the meta-schema enforces this too).
    if (allowed.has(f.key) && f.pii === "none" && facts.fields[f.key] !== undefined) fields[f.key] = facts.fields[f.key];
  }
  const { emailDomain, isFreeMail, source } = facts.derived;
  return {
    campaignId: config.id,
    vertical: config.vertical,
    fields,
    derived: { emailDomain, isFreeMail, source },
    deterministic: { score: base.score, tier: base.tier, maxScore: config.scoring.max },
  };
}

/**
 * Apply an already-validated enrichment output to a deterministic score. Pure.
 * Low confidence is ignored; the adjustment is clamped to ±maxAdjustment; a hard disqualification is never revived.
 */
export function clampEnrichment(config: CampaignConfig, base: ScoringResult, out: EnrichmentOutput, enricherId: string): ScoringResult {
  const policy = config.scoring.enrichment;
  const skip = (detail: string, extra: Partial<ScoringResult> = {}): ScoringResult => ({
    ...base,
    ...extra,
    trace: [...base.trace, { stage: "enrich", id: enricherId, outcome: "skip", detail }],
  });
  if (!policy?.enabled) return skip("disabled");
  if (base.disqualified?.severity === "hard") return skip("hard_disqualified");
  if (out.confidence < policy.minConfidence) {
    return skip(`confidence ${out.confidence} < ${policy.minConfidence}`, {
      enrichment: { applied: false, adjustment: 0, confidence: out.confidence, enricherId },
    });
  }
  const bounded = clamp(out.adjustment, -policy.maxAdjustment, policy.maxAdjustment);
  const score = clamp(base.score + bounded, 0, config.scoring.max);
  const trace: TraceEvent[] = [...base.trace];
  if (bounded !== out.adjustment) trace.push({ stage: "enrich", id: enricherId, outcome: "clamp", detail: `${out.adjustment}->${bounded}` });
  trace.push({ stage: "enrich", id: enricherId, outcome: "apply", points: bounded, detail: `confidence=${out.confidence}` });
  return {
    ...base,
    score,
    tier: tierFor(config.scoring, score),
    enrichment: { applied: true, adjustment: bounded, confidence: out.confidence, enricherId, rationale: out.rationale },
    trace,
  };
}
