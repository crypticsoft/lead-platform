import {
  clampEnrichment,
  decideLead,
  EnrichmentOutputSchema,
  minimizeForEnrichment,
  runValidation,
  scoreDeterministic,
  type Authority,
  type CampaignFacts,
  type CompiledCampaign,
  type MinimizedLead,
  type PipelineResult,
  type ScoringResult,
  type ValidationDeps,
} from "@lead-platform/kernel";
import { validateStandard, type CampaignConfig, type LeadEnvelope, type StandardSchemaV1 } from "@lead-platform/contracts";

/** An outside scorer (a model or a service). It sees only the minimized, non-PII view. */
export interface Enricher {
  id: string;
  /** Return raw output; it is validated before use. */
  enrich(input: MinimizedLead, signal: AbortSignal): Promise<unknown>;
}

export interface EnrichmentOpts {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** The I/O shell around the kernel's pure `clampEnrichment`. Fails open to the deterministic score. */
export async function applyEnrichment(
  config: CampaignConfig,
  facts: CampaignFacts,
  base: ScoringResult,
  enricher: Enricher | undefined,
  opts: EnrichmentOpts = {},
): Promise<ScoringResult> {
  const policy = config.scoring.enrichment;
  const skip = (detail: string): ScoringResult => ({
    ...base,
    trace: [...base.trace, { stage: "enrich", id: enricher?.id ?? "none", outcome: "skip", detail }],
  });
  if (!policy?.enabled || !enricher) return skip("disabled");
  if (base.disqualified?.severity === "hard") return skip("hard_disqualified");

  const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? 2500), ...(opts.signal ? [opts.signal] : [])]);
  let raw: unknown;
  try {
    raw = await enricher.enrich(minimizeForEnrichment(config, facts, base), signal);
  } catch {
    return skip(signal.aborted ? "timeout" : "error");
  }
  const out = await validateStandard(EnrichmentOutputSchema as unknown as StandardSchemaV1<unknown, ReturnType<typeof EnrichmentOutputSchema.parse>>, raw);
  if (!out.ok) return skip("invalid_output");
  return clampEnrichment(config, base, out.value, enricher.id);
}

export interface PipelineDeps extends ValidationDeps, EnrichmentOpts {
  enricher?: Enricher;
}

/** Validate, score, optionally enrich, route. */
export async function runLeadPipeline(
  compiled: CompiledCampaign,
  schema: StandardSchemaV1<unknown, LeadEnvelope>,
  candidate: unknown,
  deps: PipelineDeps,
  authority: Authority,
): Promise<PipelineResult> {
  const v = await runValidation(compiled, schema, candidate, deps);
  if (v.status === "invalid") return { status: "invalid", authority, issues: v.issues, trace: v.trace };
  if (v.status === "rejected") return decideLead(compiled, v, authority, deps.now());
  const base = scoreDeterministic(compiled.config.scoring, v.facts);
  const enriched = await applyEnrichment(compiled.config, v.facts, base, deps.enricher, {
    ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  return decideLead(compiled, v, authority, deps.now(), () => enriched);
}
