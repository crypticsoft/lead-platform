import { afterEach, describe, expect, it } from "vitest";
import { migrate, MIGRATIONS, pendingMigrations, parseConfig } from "../src/index.js";
import { boot, consent, closeDbs, freshDb, lead, post, routeAllTo, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const sources = (tenant: Record<string, string>) => Object.fromEntries(Object.entries(tenant).map(([n, t]) => [n, { preset: n === "partner" ? "generic" : "canonical", campaign: "hvac_quote_request", tenant: t, auth: { apiKey: "web-key-0123456789abcdef" } }]));

async function bootPg(extra: Record<string, unknown> = {}, o: Parameters<typeof boot>[1] = {}) {
  const db = await freshDb();
  const project = writeProject({ database: { url: "pglite://memory" }, sources: sources({ site: T1, other: T2 }), ...extra });
  const t = await boot(project, { db, nudge: false, ...o });
  return { ...t, db };
}
const run = async (t: Awaited<ReturnType<typeof bootPg>>, n = 3) => { for (let i = 0; i < n; i++) await t.engine.pgRunner!.tick(); };

describe("schema and tenant isolation", () => {
  it("migrates once, idempotently, to the eleven tables plus the inbound and chat threads, tasks and bookings", async () => {
    const db = await freshDb();
    expect(await migrate(db)).toEqual(MIGRATIONS.map((m) => m.id));
    expect(await migrate(db)).toEqual([]);
    expect(await pendingMigrations(db)).toEqual([]);
    const tables = (await db.tx((q) => q.query<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations' ORDER BY 1"))).map((r) => r.t);
    expect(tables).toEqual(["api_keys", "bookings", "chat_messages", "connections", "documents", "events", "external_refs", "inbound_messages", "jobs", "kv", "leads", "members", "suppressions", "tasks", "tenants"]);
  });

  it("a tenant's queries cannot see or write another tenant's rows, even with no WHERE clause", async () => {
    const t = await bootPg();
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await t.engine.ingest("other", post({ fields: lead({ phone: "(512) 555-0199" }), ...consent }));
    const seen = async (tenant: string, table: string) => (await t.db.tenantTx(tenant, (q) => q.query(`SELECT * FROM ${table}`))).length;
    for (const table of ["leads", "events", "jobs"]) {
      expect(await seen(T1, table)).toBeGreaterThan(0);
      const all = await t.db.tx((q) => q.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`));
      expect(await seen(T1, table) + await seen(T2, table)).toBe(Number(all[0]!.n));
    }
    // Writing a row for the other tenant is refused by the policy, not by application code.
    await expect(t.db.tenantTx(T1, (q) => q.query("INSERT INTO suppressions (tenant_id, address_hash, channel, reason) VALUES ($1,'x','sms','stop')", [T2]))).rejects.toThrow(/row-level security/);
    // With no tenant set, nothing is visible.
    expect(await t.db.tx(async (q) => { await q.exec("SET LOCAL ROLE lp_app"); return (await q.query("SELECT * FROM leads")).length; })).toBe(0);
  });
});

describe("engine mode intake", () => {
  it("records the lead, events and delivery jobs in one commit, and delivers from the record", async () => {
    const t = await bootPg();
    const r = await t.engine.ingest("site", post({ fields: lead({ urgency: "emergency" }), ...consent }));
    expect(r.status).toBe(202);
    expect(r.body.deliveries).toEqual({ crm: "queued", audit: "queued" });
    const id = r.body.leadId as string;
    const tl = await t.engine.leadTimeline(T1, id);
    expect(tl.map((e) => e.type)).toEqual(["lead.received", "consent.recorded", "lead.scored", "lead.routed"]);
    expect(JSON.stringify(tl)).not.toMatch(/555|Sam|78701/); // events hold decisions, not contact data
    await run(t);
    const sent = JSON.parse(t.calls.find((c) => c.url.includes("crm.test"))!.body);
    expect(sent.data).toMatchObject({ leadId: id, route: "dispatch", fields: { first_name: "Sam", zip: "78701", service: "install" } });
    expect(t.calls[0]!.headers["idempotency-key"]).toBe(`${id}:crm:lead.created`);
    expect((await t.engine.leadTimeline(T1, id)).map((e) => e.type)).toEqual(expect.arrayContaining(["delivery.done"]));
    expect(await t.engine.jobs()).toHaveLength(0);
  });

  it("contact fields live in `contact`, answers in `fields`", async () => {
    const t = await bootPg();
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    const row = (await t.db.tx((q) => q.query<{ contact: Record<string, unknown>; fields: Record<string, unknown> }>("SELECT contact, fields FROM leads")))[0]!;
    expect(Object.keys(row.contact).sort()).toEqual(["first_name", "phone", "zip"]);
    expect(Object.keys(row.fields)).toContain("service");
  });

  it("the same person within the window is one lead, even when two requests race", async () => {
    const t = await bootPg();
    const [a, b] = await Promise.all([t.engine.ingest("site", post({ fields: lead(), ...consent })), t.engine.ingest("site", post({ fields: lead({ first_name: "Samuel" }), ...consent }))]);
    expect([a.body.deduped, b.body.deduped].sort()).toEqual([false, true]);
    expect(a.body.leadId).toBe(b.body.leadId);
    expect((await t.db.tx((q) => q.query("SELECT 1 FROM leads"))).length).toBe(1);
    t.clock.t += 2 * 3_600_000; // past the one-hour window: a returning customer is a new lead
    const c = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    expect(c.body.deduped).toBe(false);
  });

  it("the same phone under two tenants is two leads", async () => {
    const t = await bootPg();
    const a = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    const b = await t.engine.ingest("other", post({ fields: lead(), ...consent }));
    expect(a.body.deduped).toBe(false);
    expect(b.body.deduped).toBe(false);
  });

  it("skips a destination without consent but still records the decision", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook", requiresConsent: "sms_calls" }, audit: { kind: "log" } } });
    const r = await t.engine.ingest("site", post({ fields: lead() }));
    expect(r.body.deliveries).toEqual({ crm: "skipped:no_consent", audit: "queued" });
    expect((await t.engine.leadTimeline(T1, r.body.leadId as string)).find((e) => e.type === "lead.routed")!.payload).toMatchObject({ skipped: { crm: "no_consent" } });
  });
});

describe("job runner", () => {
  it("retries with backoff and Retry-After, keeping the same idempotency key", async () => {
    const t = await bootPg({}, { statuses: [{ status: 503, retryAfter: "120" }, 200] });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await run(t, 1);
    expect(t.calls.filter((c) => c.url.includes("crm"))).toHaveLength(1);
    await run(t, 1);
    expect(t.calls.filter((c) => c.url.includes("crm"))).toHaveLength(1); // still waiting
    t.clock.t += 121_000;
    await run(t);
    const crm = t.calls.filter((c) => c.url.includes("crm"));
    expect(crm).toHaveLength(2);
    expect(crm[1]!.headers["idempotency-key"]).toBe(crm[0]!.headers["idempotency-key"]);
  });

  it("a permanent failure parks only its own lead and destination; other leads still deliver", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook" } }, routes: routeAllTo("crm") }, { statuses: [400, 200] });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await run(t);
    const second = await t.engine.ingest("site", post({ fields: lead({ phone: "(512) 555-0111" }), ...consent }));
    await run(t);
    const jobs = await t.engine.jobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "parked", parkedReason: "permanent" });
    expect(jobs[0]!.leadId).not.toBe(second.body.leadId);
    expect(t.calls).toHaveLength(2);
    // Operator retry puts it back; it now succeeds (status script repeats 200).
    expect(await t.engine.retryJob(jobs[0]!.id as string)).toBeTruthy();
    await run(t);
    expect(await t.engine.jobs()).toHaveLength(0);
  });

  it("jobs in one group run oldest first and a parked job holds back its own group", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook" } }, routes: routeAllTo("crm") }, { statuses: [400, 200] });
    const r = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await run(t);
    const id = r.body.leadId as string;
    await t.db.tx((q) => q.query("INSERT INTO jobs (tenant_id, key, kind, group_key, payload, run_at) VALUES ($1,$2,'deliver',$3,$4,$5)", [T1, `${id}:crm:lead.updated`, `${id}:crm`, { leadId: id, destination: "crm" }, new Date(t.clock.t).toISOString()]));
    await run(t);
    expect(t.calls).toHaveLength(1); // the later job is held behind the parked one
    await t.engine.retryJob((await t.engine.jobs("parked"))[0]!.id as string);
    await run(t, 4);
    expect(t.calls).toHaveLength(3); // parked one retried, then the later one
    expect(await t.engine.jobs()).toHaveLength(0);
  });

  it("a job whose worker died is reclaimed when its lease expires", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook" } }, routes: routeAllTo("crm") });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    // Simulate a crash after claiming: running, lease in the past.
    await t.db.tx((q) => q.query("UPDATE jobs SET status='running', lease_until=$1", [new Date(t.clock.t - 1000).toISOString()]));
    await run(t, 1);
    expect(t.calls).toHaveLength(1);
    expect(await t.engine.jobs()).toHaveLength(0);
  });

  it("a live lease is not stolen", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook" } }, routes: routeAllTo("crm") });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await t.db.tx((q) => q.query("UPDATE jobs SET status='running', lease_until=$1", [new Date(t.clock.t + 60_000).toISOString()]));
    const before = t.calls.length;
    await run(t, 1);
    expect(t.calls.length).toBe(before);
  });

  it("a lead deleted before delivery parks its job instead of looping", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook" } }, routes: routeAllTo("crm") });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await t.db.tx(async (q) => { await q.query("DELETE FROM events"); await q.query("DELETE FROM leads"); });
    await run(t, 1);
    expect((await t.engine.jobs("parked"))[0]).toMatchObject({ parkedReason: "permanent", lastError: expect.stringContaining("no longer exists") });
  });
});

describe("engine mode operations", () => {
  it("doctor checks the database and reports parked jobs", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook" } }, routes: routeAllTo("crm") }, { statuses: [400] });
    expect((await t.engine.doctor()).checks.find((c) => c.probe === "database")).toMatchObject({ green: true, detail: "reachable, migrations current" });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await run(t);
    expect((await t.engine.doctor()).checks.find((c) => c.probe === "queue")).toMatchObject({ green: false, detail: "0 pending, 0 running, 1 parked" });
  });

  it("config: engine mode needs a tenant on every source and cannot also use a spool", () => {
    const p = writeProject({ database: { url: "pglite://memory" } });
    expect(() => parseConfig(require("node:fs").readFileSync(p.path, "utf8"), p.dir, {})).toThrow(/engine mode needs a tenant uuid on every source/);
    const q = writeProject({ database: { url: "pglite://memory" }, sources: sources({ site: T1 }) }, { spool: true });
    expect(() => parseConfig(require("node:fs").readFileSync(q.path, "utf8"), q.dir, {})).toThrow(/either `spool`/);
  });

  it("shutdown stops claiming and leaves pending work in the database", async () => {
    const t = await bootPg({ destinations: { crm: { url: "https://crm.test/hook" } }, routes: routeAllTo("crm") }, { statuses: [503] });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await run(t, 1);
    const db2 = t.db;
    const left = await t.engine.pgRunner!.drain(200);
    expect(left).toBe(1);
    void db2;
  });
});
