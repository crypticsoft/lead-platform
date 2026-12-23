import { exclusions, flowAlerts, qualityLedger, type FlowAlert, type QualityLead, type QualityRow, type Exclusion } from "@lead-platform/kernel";
import type { Sql } from "./db.js";

/** What the monitor, the ledger and the readiness board read. Every query runs inside one tenant's transaction (RLS). */

const iso = (ms: number) => new Date(ms).toISOString();
const DAY = 86_400_000;
const n = async (q: Sql, sql: string, params: unknown[] = []) => Number((await q.query<{ n: string }>(sql, params))[0]?.n ?? 0);

export async function monitor(q: Sql, sources: string[], now: number): Promise<FlowAlert[]> {
  const rows = await q.query<{ source: string; last_at: string | null; day: string; prior: string }>(
    `SELECT source, max(received_at) AS last_at,
       count(*) FILTER (WHERE received_at > $1::timestamptz)::text AS day,
       count(*) FILTER (WHERE received_at <= $1::timestamptz AND received_at > $2::timestamptz)::text AS prior
     FROM leads GROUP BY source`, [iso(now - DAY), iso(now - 15 * DAY)]);
  return flowAlerts({
    now,
    sources: rows.filter((r) => sources.includes(r.source)).map((r) => ({ source: r.source, lastAt: r.last_at ? new Date(r.last_at).getTime() : null, day: Number(r.day), prior: Number(r.prior) })),
    parked: await n(q, "SELECT count(*)::text AS n FROM jobs WHERE status = 'parked'"),
    overdue: await n(q, "SELECT count(*)::text AS n FROM jobs WHERE status = 'pending' AND run_at < $1::timestamptz", [iso(now - 15 * 60_000)]),
    uploadsFailed: await n(q, "SELECT count(*)::text AS n FROM events WHERE type = 'conversion.failed' AND occurred_at > $1::timestamptz", [iso(now - DAY)]),
  });
}

export const LEDGER_KEYS = ["source", "utm_source", "utm_campaign", "keyword", "placement"] as const;
export type LedgerKey = (typeof LEDGER_KEYS)[number];
const UTM: Record<Exclude<LedgerKey, "source">, string> = { utm_source: "utm_source", utm_campaign: "utm_campaign", keyword: "utm_term", placement: "utm_content" };
const LEDGER_LIMIT = 20_000;

export async function ledger(q: Sql, o: { by: LedgerKey; since: number; minLeads: number; isJunk: (campaignId: string, route: string) => boolean }): Promise<{ rows: QualityRow[]; suggestions: Exclusion[]; truncated: boolean }> {
  const found = await q.query<{ campaign_id: string; route: string; source: string; reasons: string[]; utm: string | null; booked: boolean; won: string | null }>(
    `SELECT l.campaign_id, l.route, l.source, l.reasons, l.touches->0->'attribution'->'utm'->>($2::text) AS utm,
       EXISTS (SELECT 1 FROM bookings b WHERE b.lead_id = l.id AND b.status = 'booked')
         OR EXISTS (SELECT 1 FROM events e WHERE e.lead_id = l.id AND e.type = 'outcome.recorded' AND e.payload->>'kind' = 'booked') AS booked,
       (SELECT coalesce(e.payload->>'valueCents', '0') FROM events e WHERE e.lead_id = l.id AND e.type = 'outcome.recorded' AND e.payload->>'kind' IN ('won','paid') ORDER BY e.seq DESC LIMIT 1) AS won
     FROM leads l WHERE l.erased_at IS NULL AND l.received_at >= $1::timestamptz ORDER BY l.received_at DESC LIMIT $3`,
    [iso(o.since), o.by === "source" ? null : UTM[o.by], LEDGER_LIMIT + 1]);
  const leads = found.slice(0, LEDGER_LIMIT).map((r): QualityLead => ({
    key: (o.by === "source" ? r.source : r.utm ?? "").slice(0, 120), junk: o.isJunk(r.campaign_id, r.route), reasons: r.reasons ?? [],
    booked: r.booked, won: r.won !== null, wonCents: Number(r.won ?? 0),
  }));
  const rows = qualityLedger(leads);
  const action = o.by === "keyword" ? "negative_keyword" as const : o.by === "placement" ? "exclude_placement" as const : undefined;
  return { rows: rows.slice(0, 200), suggestions: action ? exclusions(rows, action, o.minLeads) : [], truncated: found.length > LEDGER_LIMIT };
}

/** Proof that something worked for real in the last 30 days. */
export async function evidence(q: Sql, now: number) {
  const since = iso(now - 30 * DAY);
  const set = async (sql: string) => new Set((await q.query<{ k: string }>(sql, [since])).map((r) => r.k));
  return {
    sources: await set("SELECT DISTINCT source AS k FROM leads WHERE received_at > $1::timestamptz"),
    delivered: await set("SELECT DISTINCT payload->>'destination' AS k FROM jobs WHERE kind = 'deliver' AND status = 'done' AND last_error IS NULL AND run_at > $1::timestamptz"),
    parked: await set("SELECT DISTINCT payload->>'destination' AS k FROM jobs WHERE kind = 'deliver' AND status = 'parked' AND run_at > $1::timestamptz"),
    uploaded: await set("SELECT DISTINCT payload->>'uploader' AS k FROM jobs WHERE kind = 'convert' AND status = 'done' AND last_error IS NULL AND run_at > $1::timestamptz"),
    uploadFailed: await set("SELECT DISTINCT payload->>'uploader' AS k FROM jobs WHERE kind = 'convert' AND status = 'parked' AND run_at > $1::timestamptz"),
    texted: (await n(q, "SELECT count(*)::text AS n FROM jobs WHERE kind = 'send' AND status = 'done' AND last_error IS NULL AND run_at > $1::timestamptz", [since])) > 0,
    owners: await n(q, "SELECT count(*)::text AS n FROM members WHERE role = 'owner'"),
  };
}
