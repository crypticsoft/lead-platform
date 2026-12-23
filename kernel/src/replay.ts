import type { Facts } from "./facts.js";
import { qualify, type Qualification } from "./qualify.js";
import type { Compiled } from "./spec.js";

export interface ReplayLead {
  id: string;
  facts: Facts;
}
export interface ReplayDiff {
  id: string;
  before: Pick<Qualification, "score" | "tier"> & { route: string };
  after: Pick<Qualification, "score" | "tier"> & { route: string };
}
export interface ReplayReport {
  leads: number;
  changed: number;
  scoreChanged: number;
  tierMoves: Record<string, number>; // "warm->hot": 3
  routeMoves: Record<string, number>; // "nurture->auto_dispatch": 2
  diffs: ReplayDiff[]; // only the leads that changed
}

const view = (q: Qualification) => ({ score: q.score, tier: q.tier, route: q.route.kind });
const bump = (m: Record<string, number>, k: string) => void (m[k] = (m[k] ?? 0) + 1);

/** What would change if `proposed` had scored these leads instead of `baseline`. Pure. */
export function replay(baseline: Compiled, proposed: Compiled, leads: readonly ReplayLead[]): ReplayReport {
  const report: ReplayReport = { leads: leads.length, changed: 0, scoreChanged: 0, tierMoves: {}, routeMoves: {}, diffs: [] };
  for (const lead of leads) {
    const before = view(qualify(baseline, lead.facts));
    const after = view(qualify(proposed, lead.facts));
    if (before.score !== after.score) report.scoreChanged++;
    if (before.tier !== after.tier) bump(report.tierMoves, `${before.tier}->${after.tier}`);
    if (before.route !== after.route) bump(report.routeMoves, `${before.route}->${after.route}`);
    if (before.score !== after.score || before.tier !== after.tier || before.route !== after.route) {
      report.changed++;
      report.diffs.push({ id: lead.id, before, after });
    }
  }
  return report;
}
