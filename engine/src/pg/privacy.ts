import type { Db, Row, Sql } from "./db.js";

/**
 * Export, erasure and retention (LEA compliance-checklist 5.3, 6.1, 6.5, 6.7). Erasure keeps the lead row as a tombstone
 * (ids, decision, consent receipts) and the events that point at it, and removes everything that says who the person is or
 * what they wrote. Address hashes leave the lead; the suppression an erasure request adds keeps only a keyed hash.
 */

/** Everything held about these leads. Operator only: it is the whole record, contact data included. */
export async function exportLeads(q: Sql, leadIds: string[]): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const id of leadIds) {
    const lead = (await q.query<Row>("SELECT id, campaign_id, source, documents_used, score, tier, route, reasons, contact, fields, touches, consent, received_at, erased_at FROM leads WHERE id = $1", [id]))[0];
    if (!lead) continue;
    out.push({
      lead,
      events: await q.query("SELECT type, actor, payload, occurred_at FROM events WHERE lead_id = $1 ORDER BY seq", [id]),
      received: await q.query("SELECT body, received_at FROM inbound_messages WHERE lead_id = $1 ORDER BY received_at", [id]),
      sent: await q.query("SELECT payload->>'channel' AS channel, payload->>'template' AS template, payload->>'text' AS text, payload->'data' AS data, status, run_at FROM jobs WHERE kind = 'send' AND payload->>'leadId' = $1 ORDER BY seq", [id]),
      chat: await q.query("SELECT direction, body, at FROM chat_messages WHERE lead_id = $1 ORDER BY seq", [id]),
      bookings: await q.query("SELECT calendar_id, service, starts_at, ends_at, status, cancel_reason, notes FROM bookings WHERE lead_id = $1 ORDER BY starts_at", [id]),
      tasks: await q.query("SELECT kind, title, status, meta, created_at, completed_at FROM tasks WHERE lead_id = $1 ORDER BY created_at", [id]),
    });
  }
  return out;
}

export interface Erasure {
  /** Destinations that were sent the lead and can be told to delete it. */
  notified: string[];
  /** Destinations that were sent it and cannot: a person deletes it there. */
  manual: string[];
  /** Destinations owed an opt-out notice that had not gone out; it cannot be sent once the address is gone. */
  unsentOptOuts: string[];
}

export async function eraseLead(q: Sql, tenantId: string, leadId: string, o: { at: string; why: "request" | "retention"; erases?: (destination: string) => boolean }): Promise<Erasure | undefined> {
  const found = await q.query<Row>("SELECT erased_at FROM leads WHERE id = $1 FOR UPDATE", [leadId]);
  if (!found[0] || found[0].erased_at) return undefined;
  const out: Erasure = { notified: [], manual: [], unsentOptOuts: [] };

  // Who may hold a copy: any delivery that was attempted, including one running now.
  const holders = await q.query<{ destination: string }>("SELECT payload->>'destination' AS destination FROM jobs WHERE kind = 'deliver' AND payload->>'leadId' = $1 AND (attempts > 0 OR status IN ('done','running'))", [leadId]);
  const unsent = await q.query<{ destination: string }>("SELECT payload->>'destination' AS destination FROM jobs WHERE kind = 'suppress' AND status <> 'done' AND payload->'leadIds' @> jsonb_build_array($1::text)", [leadId]);
  out.unsentOptOuts = [...new Set(unsent.map((r) => r.destination))];

  // An ad platform keeps what it was sent; there is no call that takes it back.
  const told = await q.query<{ uploader: string }>("SELECT DISTINCT payload->>'uploader' AS uploader FROM jobs WHERE kind = 'convert' AND status = 'done' AND last_error IS NULL AND payload->>'leadId' = $1", [leadId]);

  // Nothing queued for this person goes out. A job running now finds the record erased.
  await q.query("UPDATE jobs SET status = 'done', last_error = 'erased' WHERE (status IN ('pending','parked') OR (status = 'running' AND kind = 'convert')) AND (payload->>'leadId' = $1 OR (kind = 'suppress' AND payload->'leadIds' @> jsonb_build_array($1::text)))", [leadId]);
  await q.query("UPDATE jobs SET payload = payload - 'text' - 'data' WHERE payload->>'leadId' = $1", [leadId]);

  if (o.erases) {
    for (const { destination } of holders) {
      if (!o.erases(destination)) { out.manual.push(destination); continue; }
      // Same group as the delivery, so it arrives after one that is still running.
      await q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'erase',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING", [tenantId, `${leadId}:${destination}:lead.erased`, `${leadId}:${destination}`, { leadId, destination }, o.at]);
      out.notified.push(destination);
    }
  }

  if (o.erases) out.manual.push(...told.map((r) => r.uploader));
  await q.query("DELETE FROM inbound_messages WHERE lead_id = $1", [leadId]);
  await q.query("DELETE FROM chat_messages WHERE lead_id = $1", [leadId]);
  await q.query("UPDATE bookings SET notes = NULL, cancel_reason = NULL, status = CASE WHEN status = 'booked' AND starts_at > $2::timestamptz THEN 'cancelled' ELSE status END WHERE lead_id = $1", [leadId, o.at]);
  await q.query("UPDATE tasks SET title = 'erased', meta = '{}', status = CASE WHEN status = 'open' THEN 'cancelled' ELSE status END WHERE lead_id = $1", [leadId]);
  await q.query("UPDATE events SET payload = payload - 'notes' - 'note' - 'reason' WHERE lead_id = $1 AND type LIKE 'booking.%'", [leadId]);
  await q.query("UPDATE leads SET contact = '{}', fields = '{}', reach = '{}', touches = '[]', phone_hash = NULL, email_hash = NULL, dedupe_key = 'erased:' || id, erased_at = $2 WHERE id = $1", [leadId, o.at]);
  await q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,'lead.erased','engine',$3,$4)", [tenantId, leadId, { why: o.why }, o.at]);
  return out;
}

/** Leads past their keep-by date: received before the cutoff, with no text from them since and no visit still ahead. */
export async function expiredLeads(db: Db, tenantId: string, cutoff: string, at: string, limit: number): Promise<string[]> {
  const rows = await db.tenantTx(tenantId, (q) => q.query<{ id: string }>(
    `SELECT l.id FROM leads l WHERE l.tenant_id = $1 AND l.erased_at IS NULL AND l.received_at < $2::timestamptz
       AND NOT EXISTS (SELECT 1 FROM inbound_messages m WHERE m.lead_id = l.id AND m.received_at >= $2::timestamptz)
       AND NOT EXISTS (SELECT 1 FROM chat_messages c WHERE c.lead_id = l.id AND c.at >= $2::timestamptz)
       AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.lead_id = l.id AND b.ends_at >= $2::timestamptz)
       AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.lead_id = l.id AND b.status = 'booked' AND b.starts_at > $3::timestamptz)
     ORDER BY l.received_at LIMIT $4`, [tenantId, cutoff, at, limit]));
  return rows.map((r) => r.id);
}
