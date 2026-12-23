import type { CompiledCampaign } from "./compile.js";
import { decideLead } from "./pipeline.js";
import { DEFAULT_DISPOSABLE, DEFAULT_FREEMAIL, runValidation, withCheckResults, type ValidationResult } from "./validate.js";
import type { CheckResult } from "@lead-platform/contracts";

/**
 * What a proposed campaign would do to leads already received (ported from lgas `approvals/impact.py`). Each stored lead is
 * run through the live campaign and the proposed one, both with the pure pipeline, so the difference is the proposal's
 * alone ("before" is a re-score, not the stored tier). Pure: the clock is the lead's own receipt time.
 */
export interface StoredLead {
  id: string;
  /** Fields and contact merged, as the campaign's own field keys. */
  fields: Record<string, unknown>;
  /** The lead's consent receipts, `{ id: { granted, textVersion } }`. */
  consent: Record<string, { granted: boolean; textVersion: string }>;
  receivedAt: number;
  /** Lookup results recorded at intake; replay reuses them rather than looking anything up again. */
  checks?: CheckResult[];
}

export interface Decision { valid: boolean; tier: string; route: string; score: number }
export interface ImpactExample { id: string; before: Decision; after: Decision }
export interface CampaignImpact {
  status: "ready" | "no_recent_leads";
  leadsScored: number;
  changed: { tier: number; route: number; either: number };
  tierMix: { before: Record<string, number>; after: Record<string, number> };
  routeMix: { before: Record<string, number>; after: Record<string, number> };
  /** The newest leads that moved, at most five. Ids and decisions only, never contact data. */
  examples: ImpactExample[];
  /** Total predicted conversion value over the scored leads, in cents; present when either version sets values. */
  value?: { beforeCents: number; afterCents: number };
  /** Leads that pass the live form but fail the proposed one, and on which fields. */
  validation: { checked: number; wouldFail: number; fields: { path: string; leads: number }[] };
}

const bump = (m: Record<string, number>, k: string) => void (m[k] = (m[k] ?? 0) + 1);
const DEPS = (now: number) => ({ now: () => now, disposableDomains: DEFAULT_DISPOSABLE, freeMailDomains: DEFAULT_FREEMAIL });

async function decide(c: CompiledCampaign, l: StoredLead): Promise<{ d: Decision; paths: string[] }> {
  const candidate = {
    campaignId: c.config.id, campaignVersion: c.config.version, fields: l.fields, consent: l.consent,
    meta: { idempotencyKey: l.id, startedAt: l.receivedAt - 60_000, submittedAt: l.receivedAt, source: "form" as const },
  };
  const deps = DEPS(l.receivedAt);
  let v: ValidationResult = await runValidation(c, c.strictSchema, candidate, deps);
  if (v.status === "invalid") {
    const coerced = await runValidation(c, c.formSchema, candidate, deps);
    if (coerced.status !== "invalid") v = coerced;
  }
  if (v.status === "invalid") return { d: { valid: false, tier: "invalid", route: "invalid", score: 0 }, paths: v.issues.map((i) => i.path ?? "") };
  const declared = (l.checks ?? []).filter((x) => c.config.fields.some((f) => f.key === x.field && f.checks?.includes(x.check)));
  const r = decideLead(c, withCheckResults(c, v, declared), "authoritative", l.receivedAt);
  return { d: { valid: true, tier: r.scoring?.tier ?? "rejected", route: r.routing.destination.id, score: r.scoring?.score ?? 0 }, paths: [] };
}

/** `leads` newest first. A lead that already fails the live form is left out of `validation.checked`. */
export async function replayCampaign(live: CompiledCampaign, proposed: CompiledCampaign, leads: readonly StoredLead[]): Promise<CampaignImpact> {
  const out: CampaignImpact = {
    status: leads.length ? "ready" : "no_recent_leads", leadsScored: 0, changed: { tier: 0, route: 0, either: 0 },
    tierMix: { before: {}, after: {} }, routeMix: { before: {}, after: {} }, examples: [], validation: { checked: 0, wouldFail: 0, fields: [] },
  };
  if (!leads.length) return out;
  const worth = (c: CompiledCampaign, d: Decision) => c.config.conversionValues?.byTier[d.tier] ?? 0;
  if (live.config.conversionValues || proposed.config.conversionValues) out.value = { beforeCents: 0, afterCents: 0 };
  const failing: Record<string, number> = {};
  for (const l of leads) {
    const before = await decide(live, l);
    const after = await decide(proposed, l);
    if (before.d.valid) {
      out.validation.checked++;
      if (!after.d.valid) {
        out.validation.wouldFail++;
        for (const p of new Set(after.paths)) failing[p] = (failing[p] ?? 0) + 1;
        continue; // a lead the proposed form refuses has no "after" decision to compare
      }
    } else if (!after.d.valid) continue; // fails both: nothing to say
    out.leadsScored++;
    if (out.value) { out.value.beforeCents += worth(live, before.d); out.value.afterCents += worth(proposed, after.d); }
    bump(out.tierMix.before, before.d.tier); bump(out.tierMix.after, after.d.tier);
    bump(out.routeMix.before, before.d.route); bump(out.routeMix.after, after.d.route);
    const tier = before.d.tier !== after.d.tier, route = before.d.route !== after.d.route;
    if (tier) out.changed.tier++;
    if (route) out.changed.route++;
    if (tier || route || before.d.score !== after.d.score) {
      if (tier || route) out.changed.either++;
      if ((tier || route) && out.examples.length < 5) out.examples.push({ id: l.id, before: before.d, after: after.d });
    }
  }
  out.validation.fields = Object.entries(failing).map(([path, n]) => ({ path, leads: n })).sort((a, b) => b.leads - a.leads || a.path.localeCompare(b.path));
  if (!out.leadsScored && !out.validation.wouldFail) out.status = "no_recent_leads";
  return out;
}
