import type { Suppression } from "@lead-platform/contracts";
import { normalizeEmail, normalizePhone } from "@lead-platform/kernel";
import type { Db, Sql } from "./db.js";

/**
 * Suppression fan-out: an opt-out recorded here is told to every destination that was sent that person's lead, so a
 * customer's CRM does not go on texting them. One `suppress` job per destination, written in the same transaction as
 * the change. Only those destinations: they already hold the address, and no other tenant's destination learns it.
 * Its group is (destination, person), so `created` and `lifted` arrive in order and a failing one holds up nothing else,
 * including a delivery still waiting.
 */
export interface SuppressionChange {
  action: Suppression["action"];
  channel: Suppression["channel"];
  reason: string;
  hash: string;
  /** What caused it (a carrier message id, a lead id): the same cause queues once. */
  cause: string;
  at: string;
}
export interface SuppressPayload extends Omit<Suppression, "address"> { destination: string; leadId: string }

export async function enqueueSuppression(q: Sql, tenantId: string, c: SuppressionChange, suppresses: (destination: string) => boolean): Promise<number> {
  const column = c.channel === "email" ? "email_hash" : "phone_hash";
  const rows = await q.query<{ destination: string; lead_id: string }>(
    `SELECT DISTINCT j.payload->>'destination' AS destination, l.id AS lead_id FROM leads l
     JOIN jobs j ON j.tenant_id = l.tenant_id AND j.kind = 'deliver' AND j.payload->>'leadId' = l.id::text
     WHERE l.tenant_id = $1 AND l.${column} = $2`, [tenantId, c.hash]);
  const byDestination = new Map<string, string[]>();
  for (const r of rows) if (suppresses(r.destination)) byDestination.set(r.destination, [...(byDestination.get(r.destination) ?? []), r.lead_id]);
  for (const [destination, leadIds] of byDestination) {
    const group = `suppress:${destination}:${c.channel}:${c.hash}`;
    const payload: SuppressPayload = { destination, leadId: leadIds[0]!, leadIds, action: c.action, channel: c.channel, reason: c.reason };
    await q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'suppress',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING", [tenantId, `${group}:${c.action}:${c.cause}`, group, payload, c.at]);
  }
  return byDestination.size;
}

/** What the destination is told. The address is read from the lead now, so a job never holds contact data. */
export async function loadSuppression(db: Db, tenantId: string, p: SuppressPayload): Promise<Suppression> {
  const rows = await db.tenantTx(tenantId, (q) => q.query<{ reach: { phone?: string; email?: string } }>("SELECT reach FROM leads WHERE id = ANY($1::uuid[])", [p.leadIds]));
  const address = rows.map((r) => (p.channel === "email" ? normalizeEmail(r.reach.email) : normalizePhone(r.reach.phone))).find(Boolean);
  return { action: p.action, channel: p.channel, reason: p.reason, leadIds: p.leadIds, ...(address ? { address } : {}) };
}
