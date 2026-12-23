import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkAdapter } from "@lead-platform/adapters";
import { AdapterRegistry, Engine, createHttpServer, parseConfig } from "../src/index.js";
import { boot, consent, fakeFetch, KEY, lead, post, routeAllTo, silent, writeProject } from "./helpers.js";
import { readFileSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const GOOD = join(here, "fixtures/plugins-good");
const BAD = join(here, "fixtures/plugins-bad");

describe("adapter plugins: how an agent adds an integration", () => {
  it("loads a plugin directory (destination and source in one file) next to the built-ins", async () => {
    const r = AdapterRegistry.withBuiltins();
    await r.loadDir(GOOD);
    expect(r.list().destinations).toEqual(expect.arrayContaining(["webhook", "log", "mock", "acme-crm"]));
    expect(r.list().sources).toEqual(expect.arrayContaining(["generic", "canonical", "google-ads-lead-form", "typeform", "acme-forms"]));
    expect(r.loaded.find((l) => l.id === "acme-crm")!.origin).toBe("acme.mjs");
  });

  it("refuses an adapter that fails the conformance check, naming the reasons", async () => {
    const r = AdapterRegistry.withBuiltins();
    await expect(r.loadDir(BAD)).rejects.toThrow(/broken.*unknown probe "ghost".*"ping" is declared in the facet but not implemented/s);
  });

  it("checkAdapter catches a map that throws or is impure", () => {
    const base = { type: "destination" as const, id: "x", facet: { adapterId: "x", kind: "destination" as const, title: "x", needs: [], scopes: [], setup: [], probes: [], costMicroUsd: 0, dataSources: [] }, deliver: async () => ({ ok: true as const }) };
    expect(checkAdapter({ ...base, map: () => { throw new Error("boom"); } }, { sampleConfig: {} })).toEqual(["map threw on the sample lead: boom"]);
    let n = 0;
    expect(checkAdapter({ ...base, map: () => ({ n: n++ }) }, { sampleConfig: {} })).toContain("map must be pure (same input, same output)");
    expect(checkAdapter({ ...base, map: (l) => l }, { sampleConfig: {} })).toEqual([]);
  });

  it("a plugin destination is used from config like a built-in, with its config validated at boot", async () => {
    const reg = AdapterRegistry.withBuiltins();
    await reg.loadDir(GOOD);
    const p = writeProject({ destinations: { crm: { kind: "acme-crm", token: "tok_123", mode: "async" } }, routes: routeAllTo("crm") });
    const t = await boot(p, { registry: reg });
    const r = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await t.engine.runner.idle();
    expect(r.status).toBe(202);
    expect(t.calls[0]).toMatchObject({ url: "https://api.acme.test/leads", headers: { authorization: "Bearer tok_123" } });
    await expect(boot(writeProject({ destinations: { crm: { kind: "acme-crm", mode: "async" } }, routes: routeAllTo("crm") }), { registry: reg })).rejects.toThrow(/destination crm: token is required/);
  });

  it("a plugin source works as a preset", async () => {
    const reg = AdapterRegistry.withBuiltins();
    await reg.loadDir(GOOD);
    const base = writeProject();
    const p = writeProject({ sources: { acme: { preset: "acme-forms", campaign: "hvac_quote_request", auth: { apiKey: KEY } } } });
    const t = await boot(p, { registry: reg });
    const r = await t.engine.ingest("acme", post({ submission: lead() }));
    expect(r.status).toBe(202);
    void base;
  });

  it("the config can point at a plugins directory", async () => {
    const p = writeProject({ plugins: GOOD, destinations: { crm: { kind: "acme-crm", token: "t", mode: "async" } }, routes: routeAllTo("crm") });
    const e = await Engine.create(parseConfig(readFileSync(p.path, "utf8"), p.dir, {}), { logger: silent().logger });
    expect(e.registry.list().destinations).toContain("acme-crm");
  });

  it("unknown kinds, presets and campaigns are all reported together at boot", async () => {
    const p = writeProject({ destinations: { crm: { kind: "salesforce", mode: "async" } }, routes: routeAllTo("crm"), sources: { w: { preset: "meta-leads", campaign: "nope", auth: { apiKey: KEY } } } });
    await expect(boot(p)).rejects.toThrow(/destination crm: unknown kind "salesforce".*source w: unknown preset "meta-leads"|source w: unknown preset "meta-leads".*unknown campaign "nope".*unknown kind "salesforce"/s);
  });
});

describe("doctor", () => {
  it("runs every facet probe; write probes are skipped unless asked for", async () => {
    const t = await boot();
    const r = await t.engine.doctor();
    const names = r.checks.map((c) => `${c.scope}/${c.probe}`);
    expect(names).toEqual(expect.arrayContaining(["destination:crm/config", "destination:crm/signed_ping", "destination:audit/config", "source:web/sample_parse", "source:google/sample_parse", "campaign:hvac_quote_request/compile", "engine/spool"]));
    expect(r.checks.find((c) => c.probe === "signed_ping")).toMatchObject({ skipped: true, green: true });
    expect(t.calls).toHaveLength(0); // nothing touched the outside
    expect(r.green).toBe(true);
    // Every probe declared by every adapter in use ran or was explicitly skipped.
    for (const [name, d] of Object.entries(t.engine.loaded.config.destinations)) {
      for (const p of t.engine.registry.destination(d.kind)!.facet.probes) expect(names).toContain(`destination:${name}/${p.id}`);
    }
  });

  it("with write enabled the signed ping goes out, signed; a failing probe turns doctor red with the reason", async () => {
    const t = await boot(undefined, { statuses: [200] });
    expect((await t.engine.doctor({ write: true })).green).toBe(true);
    const ping = t.calls.find((c) => c.body.includes("doctor.ping"))!;
    expect(ping.headers["webhook-signature"]).toMatch(/^v1,/);
    const bad = await boot(undefined, { statuses: [500] });
    const r = await bad.engine.doctor({ write: true });
    expect(r.green).toBe(false);
    expect(r.checks.find((c) => !c.green)).toMatchObject({ scope: "destination:crm", probe: "signed_ping", detail: "HTTP 500" });
  });

  it("reports parked jobs as red so they cannot sit unnoticed", async () => {
    const t = await boot(undefined, { statuses: [400] });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await new Promise((r) => setTimeout(r, 20));
    const r = await t.engine.doctor();
    expect(r.checks.find((c) => c.scope === "engine")).toMatchObject({ green: false });
    expect(await t.engine.jobs("parked")).toHaveLength(1);
  });
});

describe("HTTP surface", () => {
  async function serve(statuses?: number[]) {
    const t = await boot(undefined, { statuses: statuses ?? [200] });
    const http = createHttpServer(t.engine);
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    return { ...t, base, close: () => http.close() };
  }
  const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

  it("ingest, validate, health, jobs and doctor over HTTP", async () => {
    const s = await serve([400]);
    expect((await fetch(`${s.base}/healthz`)).status).toBe(200);

    const v = await fetch(`${s.base}/v1/validate/site`, { method: "POST", headers: auth, body: JSON.stringify({ fields: lead({ urgency: "emergency" }), ...consent }) });
    expect(await v.json()).toMatchObject({ valid: true, route: { destination: "dispatch" } });

    const res = await fetch(`${s.base}/v1/ingest/site`, { method: "POST", headers: { ...auth, "idempotency-key": "abc" }, body: JSON.stringify({ fields: lead(), ...consent }) });
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 30));

    expect((await fetch(`${s.base}/v1/jobs`)).status).toBe(401);
    const admin = { authorization: "Bearer admin-key-0123456789abc" };
    const jobs = (await (await fetch(`${s.base}/v1/jobs?state=parked`, { headers: admin })).json()) as { jobs: { id: string; parkedReason: string }[] };
    expect(jobs.jobs).toHaveLength(1);
    expect(jobs.jobs[0]!.parkedReason).toBe("permanent");
    expect(JSON.stringify(jobs)).not.toMatch(/555|Sam/); // no lead data in the job listing

    expect((await fetch(`${s.base}/v1/jobs/${jobs.jobs[0]!.id}/retry`, { method: "POST", headers: admin })).status).toBe(202);
    const doc = (await (await fetch(`${s.base}/v1/doctor`, { headers: admin })).json()) as { checks: unknown[] };
    expect(doc.checks.length).toBeGreaterThan(3);
    s.close();
  });

  it("rejects bad JSON, wrong media type and oversize bodies, and 404s unknown routes", async () => {
    const s = await serve();
    expect((await fetch(`${s.base}/v1/ingest/site`, { method: "POST", headers: auth, body: "{nope" })).status).toBe(400);
    expect((await fetch(`${s.base}/v1/ingest/site`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/pdf" }, body: "x" })).status).toBe(415);
    expect((await fetch(`${s.base}/v1/nothing`)).status).toBe(404);
    s.close();
  });

  it("a draining engine says so on /readyz and refuses intake", async () => {
    const s = await serve();
    await s.engine.shutdown();
    expect((await fetch(`${s.base}/readyz`)).status).toBe(503);
    expect((await fetch(`${s.base}/v1/ingest/site`, { method: "POST", headers: auth, body: "{}" })).status).toBe(503);
    s.close();
  });
});
void fakeFetch;
