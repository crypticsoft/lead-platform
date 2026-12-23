import type { Db } from "./db.js";

/** Eleven tables. Audit, usage, conversions and consent receipts are events; deliveries, sends and timers are jobs. */
const TENANT_TABLES = ["members", "api_keys", "documents", "leads", "events", "jobs", "kv", "suppressions", "connections", "external_refs"];

const M001 = `
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lp_app') THEN CREATE ROLE lp_app NOLOGIN; END IF; END $$;
-- The role the engine connects as must be able to drop to lp_app (managed Postgres users are not superusers).
GRANT lp_app TO CURRENT_USER;

CREATE TABLE tenants (id uuid PRIMARY KEY, name text NOT NULL, tier text NOT NULL DEFAULT 'free');
CREATE TABLE members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), role text NOT NULL, chat_identities jsonb NOT NULL DEFAULT '{}');
CREATE TABLE api_keys (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), scopes text[] NOT NULL DEFAULT '{}', hash text NOT NULL);
CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  kind text NOT NULL, version int NOT NULL, content_hash text NOT NULL, status text NOT NULL, body jsonb NOT NULL, impact jsonb,
  UNIQUE (tenant_id, kind, version));
CREATE TABLE leads (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id),
  campaign_id text NOT NULL, source text NOT NULL, documents_used jsonb NOT NULL DEFAULT '{}',
  score int NOT NULL, score_terms jsonb NOT NULL DEFAULT '[]', tier text NOT NULL, route text NOT NULL, reasons jsonb NOT NULL DEFAULT '[]',
  dedupe_key text NOT NULL, contact jsonb NOT NULL DEFAULT '{}', fields jsonb NOT NULL DEFAULT '{}',
  touches jsonb NOT NULL DEFAULT '[]', consent jsonb NOT NULL DEFAULT '{}', owner text,
  received_at timestamptz NOT NULL);
CREATE INDEX leads_dedupe ON leads (tenant_id, dedupe_key, received_at DESC);
CREATE TABLE events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), lead_id uuid REFERENCES leads(id),
  type text NOT NULL, actor text NOT NULL, payload jsonb NOT NULL DEFAULT '{}', occurred_at timestamptz NOT NULL, seq bigserial);
CREATE INDEX events_lead ON events (tenant_id, lead_id, occurred_at);
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id),
  key text NOT NULL, kind text NOT NULL, group_key text NOT NULL, seq bigserial,
  payload jsonb NOT NULL DEFAULT '{}', run_at timestamptz NOT NULL, lease_until timestamptz,
  attempts int NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','parked')),
  last_error text, parked_reason text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key));
CREATE INDEX jobs_due ON jobs (status, run_at);
CREATE INDEX jobs_group ON jobs (tenant_id, group_key, seq);
CREATE TABLE kv (tenant_id uuid REFERENCES tenants(id), key text NOT NULL, value jsonb NOT NULL, expires_at timestamptz);
CREATE UNIQUE INDEX kv_key ON kv (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid), key);
CREATE TABLE suppressions (tenant_id uuid NOT NULL REFERENCES tenants(id), address_hash text NOT NULL, channel text NOT NULL, reason text NOT NULL, PRIMARY KEY (tenant_id, address_hash, channel));
CREATE TABLE connections (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), provider text NOT NULL, scope_kind text NOT NULL, vault_ref text NOT NULL);
CREATE TABLE external_refs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), connection_id uuid REFERENCES connections(id),
  object_type text NOT NULL, remote_id text NOT NULL, revision text, tombstone boolean NOT NULL DEFAULT false);

GRANT USAGE ON SCHEMA public TO lp_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO lp_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO lp_app;

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (id = nullif(current_setting('app.tenant_id', true), '')::uuid);
${TENANT_TABLES.map(
  (t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ${t} USING (${t === "kv" ? "tenant_id IS NULL OR " : ""}tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);`,
).join("\n")}
`;

/**
 * Messaging. A send is a job (kind 'send'), consent receipts are events, so the only new table is the inbound thread:
 * it dedupes a carrier's retry on the provider's message id and holds the text an agent answers. Leads gain the
 * normalized way to reach the person (`reach`) and keyed hashes of the phone and email, so a STOP from a number finds
 * every lead of that person and suppressions can be checked without reading contact data.
 * As in lgas, the app role may lift only the suppression a person's own STOP created (a RESTRICTIVE policy), so an
 * operator's block or an email unsubscribe never lifts.
 */
const M002 = `
ALTER TABLE leads ADD COLUMN reach jsonb NOT NULL DEFAULT '{}', ADD COLUMN phone_hash text, ADD COLUMN email_hash text;
CREATE INDEX leads_phone ON leads (tenant_id, phone_hash, received_at DESC) WHERE phone_hash IS NOT NULL;
CREATE INDEX leads_email ON leads (tenant_id, email_hash, received_at DESC) WHERE email_hash IS NOT NULL;
CREATE TABLE inbound_messages (
  tenant_id uuid NOT NULL REFERENCES tenants(id), provider_sid text NOT NULL, lead_id uuid REFERENCES leads(id),
  body text NOT NULL, received_at timestamptz NOT NULL, PRIMARY KEY (tenant_id, provider_sid));
CREATE INDEX inbound_lead ON inbound_messages (tenant_id, lead_id, received_at DESC);
GRANT SELECT, INSERT, UPDATE, DELETE ON inbound_messages TO lp_app;
ALTER TABLE inbound_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inbound_messages USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY suppression_lift_stop_only ON suppressions AS RESTRICTIVE FOR DELETE USING (reason = 'stop_reply');
`;

/**
 * Work for people and follow-ups. One table: a rep task, whether it came from a routed lead, a hand-off (kind 'handoff',
 * the task IS the hand-off) or an operator. Its SLA watch, escalation and reassignment live on the row and in `sla` jobs.
 * Sequence enrollments are jobs (kind 'sequence') that re-queue themselves at the next step; no table of their own.
 */
const M003 = `
CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), lead_id uuid REFERENCES leads(id),
  kind text NOT NULL, title text NOT NULL, priority text NOT NULL DEFAULT 'normal', assignee text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  due_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
  meta jsonb NOT NULL DEFAULT '{}', escalation jsonb);
CREATE INDEX tasks_lead ON tasks (tenant_id, lead_id, status);
CREATE INDEX tasks_open ON tasks (tenant_id, status, due_at);
CREATE UNIQUE INDEX tasks_one_handoff ON tasks (lead_id) WHERE kind = 'handoff' AND status = 'open';
GRANT SELECT, INSERT, UPDATE, DELETE ON tasks TO lp_app;
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tasks USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE INDEX jobs_seq ON jobs ((payload->>'leadId')) WHERE kind = 'sequence';
`;

/**
 * Bookings. The calendars are configuration; a booking is a row. The double-booking guard is an exclusion constraint on the
 * blocked range (the job widened by its buffers) when the database has `btree_gist`, and always a per-calendar advisory lock
 * around the overlap check, so two concurrent bookings of one slot cannot both win either way. Busy time pulled from an outside
 * calendar lives in `kv` (`busy:<calendar>:<event>`), as does the change token (`sync:<calendar>`).
 */
const M004 = `
CREATE TABLE bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), lead_id uuid NOT NULL REFERENCES leads(id),
  calendar_id text NOT NULL, service text NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, blocked_from timestamptz NOT NULL, blocked_to timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','cancelled','rescheduled')),
  cancel_reason text, rescheduled_to uuid, rescheduled_from uuid, notes text,
  version int NOT NULL DEFAULT 1, sync_state text CHECK (sync_state IN ('pending','synced','failed')), sync_error text, external_event_id text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX bookings_lead ON bookings (tenant_id, lead_id, starts_at);
CREATE INDEX bookings_calendar ON bookings (tenant_id, calendar_id, blocked_from) WHERE status = 'booked';
GRANT SELECT, INSERT, UPDATE, DELETE ON bookings TO lp_app;
ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bookings USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
DO $guard$ BEGIN
  CREATE EXTENSION IF NOT EXISTS btree_gist;
  ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap EXCLUDE USING gist (tenant_id WITH =, calendar_id WITH =, tstzrange(blocked_from, blocked_to) WITH &&) WHERE (status = 'booked');
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'bookings_no_overlap not created (%): the advisory lock still serializes bookings', SQLERRM;
END $guard$;
`;

/** Proposals are `documents` rows with a status: who proposed and decided, why, the base version, and how the apply went. */
const M005 = `
ALTER TABLE documents
  ADD COLUMN title text, ADD COLUMN subject text, ADD COLUMN proposed_by text, ADD COLUMN required_role text NOT NULL DEFAULT 'owner',
  ADD COLUMN base_version text, ADD COLUMN decided_by text, ADD COLUMN decided_at timestamptz, ADD COLUMN decision_reason text,
  ADD COLUMN applied_at timestamptz, ADD COLUMN apply_error text, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX documents_subject ON documents (tenant_id, kind, subject, status);
`;

/** An erased lead stays as a tombstone (see `privacy.ts`). */
const M006 = `ALTER TABLE leads ADD COLUMN erased_at timestamptz;`;

/** The web chat thread. Its own table: an SMS thread is deduped on carrier ids and sent by jobs; this is neither. */
const M007 = `
CREATE TABLE chat_messages (
  seq bigserial PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), lead_id uuid NOT NULL REFERENCES leads(id),
  direction text NOT NULL CHECK (direction IN ('in','out')), body text NOT NULL, at timestamptz NOT NULL);
CREATE INDEX chat_lead ON chat_messages (tenant_id, lead_id, seq);
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_messages TO lp_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO lp_app;
ALTER TABLE chat_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chat_messages USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
`;

export const MIGRATIONS: { id: string; sql: string }[] = [
  { id: "001_init", sql: M001 },
  { id: "002_messaging", sql: M002 },
  { id: "003_work", sql: M003 },
  { id: "004_bookings", sql: M004 },
  { id: "005_proposals", sql: M005 },
  { id: "006_privacy", sql: M006 },
  { id: "007_chat", sql: M007 },
];

/** Apply anything not yet applied, each in its own transaction. Safe to run on every boot. */
export async function migrate(db: Db): Promise<string[]> {
  await db.tx((q) => q.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    await db.tx(async (q) => {
      await q.query("SELECT pg_advisory_xact_lock(727274)");
      if ((await q.query("SELECT 1 FROM schema_migrations WHERE id = $1", [m.id])).length) return;
      await q.exec(m.sql);
      await q.query("INSERT INTO schema_migrations (id) VALUES ($1)", [m.id]);
      applied.push(m.id);
    });
  }
  return applied;
}

export async function pendingMigrations(db: Db): Promise<string[]> {
  const done = new Set((await db.tx((q) => q.query<{ id: string }>("SELECT id FROM schema_migrations").catch(() => []))).map((r) => r.id));
  return MIGRATIONS.filter((m) => !done.has(m.id)).map((m) => m.id);
}
