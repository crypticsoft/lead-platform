import { createHmac } from "node:crypto";
import { enqueueConversion, type Uploaders } from "./conversions.js";
import { enqueueSuppression } from "./suppress.js";
import type { CheckResult, LeadExport } from "@lead-platform/contracts";
import type { Db, Row } from "./db.js";
import { insertEnrollment, type WorkRuntime } from "./enroll.js";
import { createTask, type NewTask } from "./tasks.js";

export interface CommitInput {
  tenantId: string;
  lead: LeadExport;
  source: string;
  /** Field keys whose campaign `pii` is not "none"; they are stored in `contact`, the rest in `fields`. */
  piiKeys: Set<string>;
  dedupeKey: string;
  dedupeWindowMs: number;
  now: number;
  campaignVersion: string;
  reasons: string[];
  checks?: CheckResult[];
  /** Config destination names to deliver to, in order. */
  destinations: string[];
  /** One entry per planned delivery: how it ended up skipped, if it did. */
  skipped?: Record<string, string>;
  /** Normalized ways to reach the person, for the send gate and for finding the lead from a STOP. */
  reach?: { phone?: string; email?: string; firstName?: string; zip?: string };
  hashSalt?: string;
  /** Destinations that can be told about an opt-out. */
  suppresses?: (destination: string) => boolean;
  /** Consent id -> the channels it covers (kernel `consentChannels`), recorded on the receipt so the gate can read it. */
  consentChannels?: Record<string, string[]>;
  /** Message steps queued in the same transaction (speed-to-lead). */
  sends?: { step: string; channel: string; template: string; data?: Record<string, unknown> }[];
  /** The tier's predicted value, sent to uploaders that map `qualified`. */
  qualified?: { valueCents: number; currency: string; uploaders: Uploaders };
  /** Work opened in the same transaction: the rep task (with its SLA watch) and the sequence a nurture route enrolls in. */
  work?: { rt: WorkRuntime; task?: Omit<NewTask, "leadId">; enroll?: string };
}

/** Keyed hash of a normalized address, per tenant and channel: what `suppressions` and the lookup columns store. */
export function addressHash(salt: string, tenantId: string, channel: string, address: string): string {
  return createHmac("sha256", salt).update(`${tenantId}|${channel}|${address}`).digest("hex");
}

/** A message step is one job per (lead, step): replaying the trigger reaches the same row. */
export const sendKey = (leadId: string, step: string) => `msg:${leadId}:${step}`;
export const sendGroup = (leadId: string, step: string) => `msg:${leadId}:${step}`;

export type CommitResult = { status: "created"; leadId: string; jobs: string[] } | { status: "duplicate"; leadId: string };

/**
 * One transaction writes the lead decision record, its events and the jobs the kernel planned, so a lead is either
 * fully recorded with its deliveries queued or not recorded at all. There is no "saved but never queued" state.
 */
export async function commitLead(db: Db, c: CommitInput): Promise<CommitResult> {
  const at = new Date(c.now).toISOString();
  return db.tenantTx(c.tenantId, async (q) => {
    // Serialise concurrent submissions of the same person so exactly one becomes the lead.
    await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${c.tenantId}:${c.dedupeKey}`]);
    const dup = await q.query<{ id: string }>("SELECT id FROM leads WHERE tenant_id = $1 AND dedupe_key = $2 AND received_at > $3 ORDER BY received_at DESC LIMIT 1", [c.tenantId, c.dedupeKey, new Date(c.now - c.dedupeWindowMs).toISOString()]);
    if (dup[0]) return { status: "duplicate" as const, leadId: dup[0].id };

    const contact: Record<string, unknown> = {};
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(c.lead.fields)) (c.piiKeys.has(k) ? contact : fields)[k] = v;
    await q.query(
      `INSERT INTO leads (id, tenant_id, campaign_id, source, documents_used, score, tier, route, reasons, dedupe_key, contact, fields, touches, consent, received_at, reach, phone_hash, email_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [c.lead.leadId, c.tenantId, c.lead.campaignId, c.source, ({ campaign: c.campaignVersion }), c.lead.score, c.lead.tier, c.lead.route, (c.reasons), c.dedupeKey, (contact), (fields), ([{ at, attribution: c.lead.attribution }]), (c.lead.consent), at,
        (c.reach ?? {}), c.reach?.phone && c.hashSalt ? addressHash(c.hashSalt, c.tenantId, "phone", c.reach.phone) : null, c.reach?.email && c.hashSalt ? addressHash(c.hashSalt, c.tenantId, "email", c.reach.email) : null],
    );
    // Events carry decisions, never contact data.
    const ev = (type: string, payload: unknown) => q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,'engine',$4,$5)", [c.tenantId, c.lead.leadId, type, (payload), at]);
    await ev("lead.received", { source: c.source, campaign: c.lead.campaignId });
    for (const [k, v] of Object.entries(c.lead.consent)) await ev("consent.recorded", { id: k, channels: c.consentChannels?.[k] ?? [], textVersion: v.textVersion, textHash: v.textHash, source: c.source });
    if (c.checks?.length) await ev("lead.checked", { results: c.checks });
    await ev("lead.scored", { score: c.lead.score, tier: c.lead.tier, reasons: c.reasons });
    await ev("lead.routed", { destination: c.lead.route, deliveries: c.destinations.filter((d) => !c.skipped?.[d]), skipped: c.skipped ?? {} });

    const jobs: string[] = [];
    for (const d of c.destinations) {
      if (c.skipped?.[d]) continue;
      const key = `${c.lead.leadId}:${d}:lead.created`;
      const r = await q.query<{ id: string }>(
        "INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'deliver',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING RETURNING id",
        [c.tenantId, key, `${c.lead.leadId}:${d}`, ({ leadId: c.lead.leadId, destination: d }), at],
      );
      if (r[0]) jobs.push(r[0].id);
    }
    // Someone who already opted out: the destinations now getting this lead must hear it too.
    if (c.suppresses) {
      const held = await q.query<{ channel: "sms" | "email"; reason: string; address_hash: string }>(
        "SELECT s.channel, s.reason, s.address_hash FROM suppressions s JOIN leads l ON l.id = $2 AND s.address_hash = CASE s.channel WHEN 'email' THEN l.email_hash ELSE l.phone_hash END WHERE s.tenant_id = $1", [c.tenantId, c.lead.leadId]);
      for (const h of held) await enqueueSuppression(q, c.tenantId, { action: "created", channel: h.channel, reason: h.reason, hash: h.address_hash, cause: c.lead.leadId, at }, c.suppresses);
    }
    if (c.qualified) await enqueueConversion(q, c.tenantId, { leadId: c.lead.leadId, kind: "qualified", currency: c.qualified.currency, valueCents: c.qualified.valueCents, at }, c.qualified.uploaders, at);
    for (const m of c.sends ?? []) {
      const r = await q.query<{ id: string }>(
        "INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'send',$3,$4,$5) ON CONFLICT (tenant_id, key) DO NOTHING RETURNING id",
        [c.tenantId, sendKey(c.lead.leadId, m.step), sendGroup(c.lead.leadId, m.step), ({ leadId: c.lead.leadId, step: m.step, channel: m.channel, template: m.template, data: m.data ?? {} }), at],
      );
      if (r[0]) jobs.push(r[0].id);
    }
    if (c.work?.task) await createTask(q, c.work.rt, c.tenantId, { ...c.work.task, leadId: c.lead.leadId });
    if (c.work?.enroll) await insertEnrollment(q, c.work.rt, c.tenantId, c.lead.leadId, c.work.enroll);
    return { status: "created" as const, leadId: c.lead.leadId, jobs };
  });
}

/** Rebuild the export a destination sees from the stored record, so jobs never carry a second copy of the contact data. */
export async function loadExport(db: Db, tenantId: string, leadId: string): Promise<LeadExport | undefined> {
  const r = await db.tenantTx(tenantId, (q) => q.query<Row>("SELECT * FROM leads WHERE id = $1 AND erased_at IS NULL", [leadId]));
  const l = r[0];
  if (!l) return undefined;
  const touches = (l.touches as { attribution?: LeadExport["attribution"] }[]) ?? [];
  return {
    leadId: l.id as string,
    campaignId: l.campaign_id as string,
    receivedAt: new Date(l.received_at as string).toISOString(),
    fields: { ...(l.contact as object), ...(l.fields as object) },
    score: l.score as number,
    tier: l.tier as string,
    route: l.route as string,
    reasons: (l.reasons as string[]) ?? [],
    attribution: touches[0]?.attribution ?? {},
    consent: (l.consent as LeadExport["consent"]) ?? {},
  };
}

export async function ensureTenants(db: Db, ids: string[]): Promise<void> {
  await db.tx(async (q) => {
    for (const id of ids) await q.query("INSERT INTO tenants (id, name) VALUES ($1::uuid, $1::text) ON CONFLICT DO NOTHING", [id]);
  });
}

/** The timeline of one lead: events in order. Decisions only; no contact data lives here. */
export async function timeline(db: Db, tenantId: string, leadId: string): Promise<{ type: string; payload: unknown; at: string }[]> {
  const r = await db.tenantTx(tenantId, (q) => q.query<Row>("SELECT type, payload, occurred_at FROM events WHERE lead_id = $1 ORDER BY seq", [leadId]));
  return r.map((e) => ({ type: e.type as string, payload: e.payload, at: new Date(e.occurred_at as string).toISOString() }));
}
