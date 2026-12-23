import { evalCondition } from "./condition.js";
import type { Compiled } from "./spec.js";
import type { Facts } from "./facts.js";

export interface TermResult {
  id: string;
  label: string;
  value: number; // 0-100
  weight: number;
  reason?: string;
}
export interface RouteResult {
  rule: string;
  kind: string;
  queue: string;
  requiresManualReview: boolean;
}
export interface Qualification {
  score: number; // integer 0-100
  tier: string;
  hardRule: string | null;
  terms: TermResult[];
  /** One line per term: `<label>=<value/100>`. */
  reasons: string[];
  route: RouteResult;
  flags: Record<string, boolean>;
}

/** Math.round for a non-negative ratio, in integers: floor(n/d + 1/2), halves up. */
const roundDiv = (n: number, d: number) => Math.floor((2 * n + d) / (2 * d));
const clamp = (n: number) => Math.max(0, Math.min(100, n));
export const fmtValue = (v: number) => String(v / 100);

/** Pure: facts and a compiled spec in, the full verdict out. No clock, no I/O. */
export function qualify(compiled: Compiled, facts: Facts): Qualification {
  const { scoring, tiers, routing, flags } = compiled.spec;
  if (!scoring || !tiers || !routing) throw new Error(`${compiled.id}: spec has no scoring, tiers or routing`);
  const ctx: Record<string, unknown> = { ...facts };

  let hardRule: string | null = null;
  const terms: TermResult[] = scoring.terms.map((t) => {
    const hit = t.cases.find((c) => evalCondition(c.when, ctx));
    if (hit?.hard && hardRule === null) hardRule = hit.hard;
    return {
      id: t.id,
      label: t.label ?? t.id,
      value: hit ? hit.value : t.default,
      weight: typeof t.weight === "number" ? t.weight : 1,
      ...(hit?.reason ? { reason: hit.reason } : {}),
    };
  });

  let raw: number;
  if (scoring.combine === "weighted") {
    const total = terms.reduce((s, t) => s + t.weight, 0);
    raw = total === 0 ? 0 : roundDiv(terms.reduce((s, t) => s + t.weight * t.value, 0), total);
  } else {
    raw = terms.reduce((s, t) => s + t.value, 0);
  }
  const adj = scoring.adjustments.reduce((s, a) => s + (evalCondition(a.when, ctx) ? a.value : 0), 0);
  const score = clamp(raw + adj);

  const floor = tiers.floor as number;
  const step = tiers.ladder.find((l) => score >= (l.min as number));
  const tier = hardRule ? tiers.belowFloor : step ? step.tier : score <= floor ? tiers.belowFloor : tiers.between;

  const rctx = { ...ctx, score, tier, hardRule: hardRule ?? undefined };
  const rule = routing.find((r) => !r.when || evalCondition(r.when, rctx));
  if (!rule) throw new Error(`${compiled.id}: no routing rule matched; end the list with a rule that has no "when"`);

  const flagOut = Object.fromEntries(Object.entries(flags ?? {}).map(([k, c]) => [k, evalCondition(c, rctx)]));
  return {
    score,
    tier,
    hardRule,
    terms,
    reasons: terms.map((t) => `${t.label}=${fmtValue(t.value)}`),
    route: { rule: rule.id, kind: rule.kind, queue: rule.queue as string, requiresManualReview: rule.manualReview },
    flags: flagOut,
  };
}
