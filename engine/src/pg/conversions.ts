import { createHash } from "node:crypto";
import { CLICK_IDS, type Conversion, type ConversionAdapter, type ConversionKind } from "@lead-platform/contracts";
import { normalizeEmail, normalizePhone } from "@lead-platform/kernel";
import type { Db, Row, Sql } from "./db.js";

/**
 * The revenue loop. A result is an `outcome.recorded` event; telling an ad platform about it is a `convert` job, one per
 * (lead, kind, uploader). A job holds ids and a value only: click ids and hashes are read from the lead when it is sent,
 * so an erased lead has nothing to send. The report is a count over events.
 */
export type Uploaders = Record<string, { actions: Partial<Record<ConversionKind, string>> }>;
export interface ConvertPayload { leadId: string; uploader: string; kind: ConversionKind; currency: string; at: string; valueCents?: number }
export interface Queued { queued: string[]; alreadySent: string[] }

const event = (q: Sql, tenantId: string, leadId: string, type: string, payload: unknown, at: string) =>
  q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,'engine',$4,$5)", [tenantId, leadId, type, payload, at]);

/** A value that changes before the upload goes out replaces the old one; after it, the platform is not told again. */
export async function enqueueConversion(q: Sql, tenantId: string, c: Omit<ConvertPayload, "uploader">, uploaders: Uploaders, now: string): Promise<Queued> {
  const out: Queued = { queued: [], alreadySent: [] };
  for (const [uploader, u] of Object.entries(uploaders)) {
    if (!u.actions[c.kind]) continue;
    const key = `conv:${c.leadId}:${c.kind}:${uploader}`;
    const r = await q.query(
      `INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'convert',$2,$3,$4)
       ON CONFLICT (tenant_id, key) DO UPDATE SET payload = EXCLUDED.payload, status = 'pending', attempts = 0, run_at = EXCLUDED.run_at, parked_reason = NULL
         WHERE jobs.status IN ('pending','parked') OR (jobs.status = 'done' AND jobs.last_error = 'skipped') RETURNING id`,
      [tenantId, key, { ...c, uploader }, now]);
    if (r.length) { out.queued.push(uploader); await event(q, tenantId, c.leadId, "conversion.queued", { uploader, kind: c.kind, valueCents: c.valueCents }, now); }
    else out.alreadySent.push(uploader);
  }
  return out;
}

export interface OutcomeInput { kind: "booked" | "won" | "lost" | "paid"; valueCents?: number | undefined; at?: string | undefined; source: string }
export type Recorded = ({ status: "recorded" | "duplicate" } & Queued) | { status: "not_found" };

/** The same result again (same kind and value) changes nothing, so a CRM may resend and a CSV may be loaded twice. */
export async function recordOutcome(db: Db, tenantId: string, leadId: string, o: OutcomeInput, c: { currency: string; uploaders: Uploaders }, now: number): Promise<Recorded> {
  return db.tenantTx(tenantId, (q) => recordOutcomeIn(q, tenantId, leadId, o, c, now));
}

/** `recordOutcome` inside a transaction the caller already holds (a booking records its own result). */
export async function recordOutcomeIn(q: Sql, tenantId: string, leadId: string, o: OutcomeInput, c: { currency: string; uploaders: Uploaders }, now: number): Promise<Recorded> {
  const at = new Date(now).toISOString();
  const lead = await q.query("SELECT 1 FROM leads WHERE id = $1 AND tenant_id = $2 AND erased_at IS NULL FOR UPDATE", [leadId, tenantId]);
  if (!lead.length) return { status: "not_found" as const };
  const last = (await q.query<{ payload: { valueCents?: number } }>("SELECT payload FROM events WHERE lead_id = $1 AND type = 'outcome.recorded' AND payload->>'kind' = $2 ORDER BY seq DESC LIMIT 1", [leadId, o.kind]))[0];
  if (last && (o.valueCents === undefined || last.payload.valueCents === o.valueCents)) return { status: "duplicate" as const, queued: [], alreadySent: [] };
  const happened = o.at ?? at;
  await event(q, tenantId, leadId, "outcome.recorded", { kind: o.kind, at: happened, source: o.source, ...(o.valueCents === undefined ? {} : { valueCents: o.valueCents, currency: c.currency }) }, at);
  const queued = o.kind === "lost" ? { queued: [], alreadySent: [] }
    : await enqueueConversion(q, tenantId, { leadId, kind: o.kind, currency: c.currency, at: happened, ...(o.valueCents === undefined ? {} : { valueCents: o.valueCents }) }, c.uploaders, at);
  return { status: "recorded" as const, ...queued };
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** What to upload now, or why there is nothing to. */
export async function loadConversion(db: Db, tenantId: string, p: ConvertPayload, u: { actions: Partial<Record<ConversionKind, string>>; windowDays: number; requiresConsent?: string | undefined }, a: ConversionAdapter): Promise<Conversion | { skipped: string }> {
  const l = (await db.tenantTx(tenantId, (q) => q.query<Row>("SELECT touches, reach, consent, received_at, erased_at FROM leads WHERE id = $1", [p.leadId])))[0];
  if (!l || l.erased_at) return { skipped: "lead_erased" };
  const action = u.actions[p.kind];
  if (!action) return { skipped: "kind_not_mapped" };
  const consent = (l.consent ?? {}) as Record<string, { granted?: boolean }>;
  if (u.requiresConsent && !consent[u.requiresConsent]?.granted) return { skipped: "no_consent" };
  const receivedAt = new Date(l.received_at as string);
  const touch = ((l.touches ?? []) as { attribution?: Record<string, string> }[])[0]?.attribution ?? {};
  const clicked = touch.clickAt ? Date.parse(touch.clickAt) : receivedAt.getTime();
  if (Date.parse(p.at) - clicked > u.windowDays * 86_400_000) return { skipped: "outside_window" };
  const reach = (l.reach ?? {}) as { phone?: string; email?: string };
  const email = normalizeEmail(reach.email);
  const phone = normalizePhone(reach.phone);
  const clickIds = Object.fromEntries(CLICK_IDS.flatMap((k) => (touch[k] && a.identifiers.includes(k) ? [[k, touch[k]]] : [])));
  const hashes = { ...(email && a.identifiers.includes("email") ? { emailSha256: sha(email.trim().toLowerCase()) } : {}), ...(phone && a.identifiers.includes("phone") ? { phoneSha256: sha(phone), phoneDigitsSha256: sha(phone.slice(1)) } : {}) };
  if (!Object.keys(clickIds).length && !Object.keys(hashes).length) return { skipped: "no_identifier" };
  return {
    eventId: `${p.leadId}:${p.kind}`, kind: p.kind, action, at: p.at, receivedAt: receivedAt.toISOString(), currency: p.currency, clickIds, ...hashes,
    ...(p.valueCents === undefined ? {} : { valueCents: p.valueCents }), ...(touch.clickAt ? { clickAt: touch.clickAt } : {}),
  };
}

export async function report(q: Sql, since: string): Promise<{ outcomes: Record<string, { count: number; valueCents: number }>; uploads: Record<string, unknown>[] }> {
  // The latest value per (lead, kind): a corrected amount counts once.
  const results = await q.query<{ kind: string; n: string; cents: string }>(
    `SELECT kind, count(*)::text AS n, coalesce(sum(cents),0)::text AS cents FROM (
       SELECT DISTINCT ON (lead_id, payload->>'kind') payload->>'kind' AS kind, (payload->>'valueCents')::bigint AS cents
       FROM events WHERE type = 'outcome.recorded' AND occurred_at >= $1::timestamptz ORDER BY lead_id, payload->>'kind', seq DESC) t GROUP BY kind`, [since]);
  // One row per conversion, in the state its latest event left it.
  const rows = await q.query<{ uploader: string; kind: string; state: string; reason: string | null; n: string; cents: string }>(
    `SELECT uploader, kind, state, reason, count(*)::text AS n, coalesce(sum(cents),0)::text AS cents FROM (
       SELECT DISTINCT ON (lead_id, payload->>'uploader', payload->>'kind') payload->>'uploader' AS uploader, payload->>'kind' AS kind,
         substr(type, 12) AS state, payload->>'reason' AS reason, (payload->>'valueCents')::bigint AS cents
       FROM events WHERE type LIKE 'conversion.%' AND occurred_at >= $1::timestamptz ORDER BY lead_id, payload->>'uploader', payload->>'kind', seq DESC) t
     GROUP BY uploader, kind, state, reason ORDER BY uploader, kind`, [since]);
  const uploads = new Map<string, { uploader: string; kind: string; queued: number; sent: number; sentValueCents: number; failed: number; skipped: Record<string, number> }>();
  for (const r of rows) {
    const k = `${r.uploader} ${r.kind}`;
    const u = uploads.get(k) ?? { uploader: r.uploader, kind: r.kind, queued: 0, sent: 0, sentValueCents: 0, failed: 0, skipped: {} };
    uploads.set(k, u);
    if (r.state === "skipped") u.skipped[r.reason ?? "unknown"] = Number(r.n);
    else if (r.state === "sent") { u.sent = Number(r.n); u.sentValueCents = Number(r.cents); }
    else if (r.state === "failed") u.failed = Number(r.n);
    else u.queued = Number(r.n);
  }
  return { outcomes: Object.fromEntries(results.map((r) => [r.kind, { count: Number(r.n), valueCents: Number(r.cents) }])), uploads: [...uploads.values()] };
}
