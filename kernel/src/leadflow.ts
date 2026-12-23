/**
 * Lead-flow monitoring and the lead-quality ledger (unified plan §6.2, §6.3). Pure: the engine reads the counts, these
 * functions judge them. Nothing here changes anything, and nothing touches ad spend.
 */
export interface SourceFlow {
  source: string;
  /** Latest lead, ms. */
  lastAt: number | null;
  /** Leads in the last 24 hours. */
  day: number;
  /** Leads in the 14 days before that. */
  prior: number;
}
export interface FlowAlert { kind: "source_silent" | "volume_drop" | "deliveries_parked" | "jobs_overdue" | "uploads_failed"; subject: string; detail: string }

const HOUR = 3_600_000;

export function flowAlerts(i: { now: number; sources: readonly SourceFlow[]; parked: number; overdue: number; uploadsFailed: number }): FlowAlert[] {
  const out: FlowAlert[] = [];
  for (const s of i.sources) {
    const perDay = s.prior / 14;
    const hours = s.lastAt === null ? null : (i.now - s.lastAt) / HOUR;
    // Six leads "missing" (and at least six hours, so a quiet night is not an outage).
    if (hours !== null && s.prior >= 28 && hours >= 6 && (perDay / 24) * hours >= 6) out.push({ kind: "source_silent", subject: s.source, detail: `no lead for ${Math.floor(hours)} hours; it usually brings ${Math.round(perDay)} a day` });
    else if (perDay >= 10 && s.day < perDay * 0.4) out.push({ kind: "volume_drop", subject: s.source, detail: `${s.day} lead(s) in 24 hours against a usual ${Math.round(perDay)}` });
  }
  if (i.parked) out.push({ kind: "deliveries_parked", subject: "queue", detail: `${i.parked} job(s) gave up and wait for a retry` });
  if (i.overdue) out.push({ kind: "jobs_overdue", subject: "queue", detail: `${i.overdue} job(s) are more than 15 minutes late: is the runner up?` });
  if (i.uploadsFailed) out.push({ kind: "uploads_failed", subject: "conversions", detail: `${i.uploadsFailed} conversion upload(s) failed in 24 hours` });
  return out;
}

export interface QualityLead { key: string; junk: boolean; reasons: readonly string[]; booked: boolean; won: boolean; wonCents: number }
export interface QualityRow { key: string; leads: number; junk: number; junkRate: number; booked: number; won: number; wonCents: number; topJunkReasons: { reason: string; count: number }[] }

export function qualityLedger(leads: readonly QualityLead[]): QualityRow[] {
  const rows = new Map<string, QualityRow & { why: Map<string, number> }>();
  for (const l of leads) {
    let r = rows.get(l.key);
    if (!r) rows.set(l.key, (r = { key: l.key, leads: 0, junk: 0, junkRate: 0, booked: 0, won: 0, wonCents: 0, topJunkReasons: [], why: new Map() }));
    r.leads++;
    if (l.junk) { r.junk++; for (const x of l.reasons) r.why.set(x, (r.why.get(x) ?? 0) + 1); }
    if (l.booked) r.booked++;
    if (l.won) { r.won++; r.wonCents += l.wonCents; }
  }
  return [...rows.values()]
    .map(({ why, ...r }) => ({ ...r, junkRate: r.junk / r.leads, topJunkReasons: [...why].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, count]) => ({ reason, count })) }))
    .sort((a, b) => b.junk - a.junk || b.leads - a.leads);
}

export interface Exclusion { action: "negative_keyword" | "exclude_placement"; value: string; evidence: { leads: number; junk: number; junkRate: number } }

/** Only where the sample is big enough, most of it is junk, and nothing from it was ever booked or sold. */
export function exclusions(rows: readonly QualityRow[], action: Exclusion["action"], minLeads: number): Exclusion[] {
  return rows.filter((r) => r.key !== "" && r.leads >= minLeads && r.junkRate >= 0.6 && r.booked === 0 && r.won === 0).map((r) => ({ action, value: r.key, evidence: { leads: r.leads, junk: r.junk, junkRate: r.junkRate } }));
}
