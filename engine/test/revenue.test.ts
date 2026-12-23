import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineConversion, defineMessaging } from "@lead-platform/adapters";
import { FacetSchema, type Conversion } from "@lead-platform/contracts";
import { AdapterRegistry, invoke } from "../src/index.js";
import { boot, closeDbs, consent, fakeFetch, freshDb, lead, NOW, post, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const CRM_KEY = "outcomes-key-0123456789";
const OWNER = "+15125550100";
const NUMBER = "+16235550100";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function bootRevenue(o: { values?: boolean; requiresConsent?: string; status?: () => boolean } = {}) {
  const sent: Conversion[] = [];
  const registry = AdapterRegistry.withBuiltins();
  registry.add(defineConversion({
    id: "capture", identifiers: ["gclid", "email", "phone"], facet: FacetSchema.parse({ adapterId: "capture", kind: "destination", title: "capture" }),
    async upload(c) { if (o.status && !o.status()) return { ok: false, retry: false, error: "HTTP 400" }; sent.push(c); return { ok: true }; },
  }));
  registry.add(defineMessaging({
    id: "capture-sms", channels: ["sms"], facet: FacetSchema.parse({ adapterId: "capture-sms", kind: "messaging", title: "capture" }),
    async send() { return { status: "sent" }; },
    inbound: {
      verify: (req) => Object.fromEntries(new URLSearchParams(req.rawBody)),
      parse: (f: Record<string, string>) => ({ messageId: f.sid!, from: f.from!, to: f.to!, body: f.body! }),
      reply: (text) => ({ contentType: "text/plain", body: text ?? "" }),
    },
  }));
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } },
    destinations: { audit: { kind: "log" } },
    routes: Object.fromEntries(["dispatch", "book_visit", "callback", "drip", "review"].map((d) => [d, ["audit"]])),
    messaging: { adapter: "capture-sms", from: NUMBER, numbers: { [NUMBER]: T1 }, webhookSecret: "secret-0123456789abcdef", publicBaseUrl: "https://leads.test" },
    conversions: { uploaders: { ads: { kind: "capture", actions: { qualified: "q1", won: "w1" }, ...(o.requiresConsent ? { requiresConsent: o.requiresConsent } : {}) } } },
    outcomes: { sources: { crm: { tenant: T1, auth: { apiKey: CRM_KEY }, mapping: { phone: "contact.phone", kind: "stage", value: "amount" }, kinds: { ClosedWon: "won" } } }, ownerPhones: { [OWNER]: T1 } },
  }, { requireConsent: false });
  if (o.values) {
    const file = join(project.dir, "campaign.json");
    const c = JSON.parse(readFileSync(file, "utf8"));
    c.conversionValues = { byTier: Object.fromEntries(c.scoring.tiers.map((t: { id: string }) => [t.id, 5000])) };
    writeFileSync(file, JSON.stringify(c));
  }
  const t = await boot(project, { db, nudge: false, registry, fetch: fakeFetch().fn });
  return { ...t, db, sent };
}
type T = Awaited<ReturnType<typeof bootRevenue>>;

const tick = async (t: T) => { for (let i = 0; i < 3; i++) await t.engine.pgRunner!.tick(); };
const intake = async (t: T, fields: Record<string, unknown> = {}, attribution: Record<string, unknown> = { gclid: "G-1" }) => {
  const r = await t.engine.ingest("site", post({ fields: lead(fields), attribution, ...consent }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  await tick(t);
  return r.body.leadId as string;
};
const outcomes = (t: T, body: string, type = "application/json", key = CRM_KEY) => t.engine.ingestOutcomes("crm", { rawBody: body, contentType: type, headers: new Headers({ authorization: `Bearer ${key}` }) });
const call = (t: T, name: string, input: unknown, as: "operator" | "agent" = "operator") => invoke(t.engine, name, input, as);
const report = async (t: T) => (await call(t, "outcome.report", {})).body as { outcomes: Record<string, unknown>; uploads: Record<string, unknown>[] };

describe("revenue loop", () => {
  it("records a result once, uploads it with the click id and hashes, and reconciles", async () => {
    const t = await bootRevenue();
    const id = await intake(t, { email: "Sam@Example.com" });
    const first = await call(t, "outcome.record", { lead: id, kind: "won", valueCents: 450000 });
    expect(first.body).toEqual({ status: "recorded", queued: ["ads"], alreadySent: [] });
    expect((await call(t, "outcome.record", { lead: id, kind: "won", valueCents: 450000 })).body.status).toBe("duplicate");
    await tick(t);
    expect(t.sent).toEqual([expect.objectContaining({ eventId: `${id}:won`, action: "w1", valueCents: 450000, currency: "USD", clickIds: { gclid: "G-1" }, phoneSha256: sha("+15125550142"), phoneDigitsSha256: sha("15125550142") })]);
    // A corrected amount after the upload is recorded but not sent again.
    expect((await call(t, "outcome.record", { lead: id, kind: "won", valueCents: 500000 })).body).toEqual({ status: "recorded", queued: [], alreadySent: ["ads"] });
    const r = await report(t);
    expect(r.outcomes).toEqual({ won: { count: 1, valueCents: 500000 } });
    expect(r.uploads).toEqual([{ uploader: "ads", kind: "won", queued: 0, sent: 1, sentValueCents: 450000, failed: 0, skipped: {} }]);
  });

  it("an agent may not record a result on its own", async () => {
    const t = await bootRevenue();
    const id = await intake(t);
    expect((await call(t, "outcome.record", { lead: id, kind: "won" }, "agent")).status).toBe(409);
  });

  it("sends the tier's predicted value at intake", async () => {
    const t = await bootRevenue({ values: true });
    await intake(t);
    expect(t.sent).toEqual([expect.objectContaining({ kind: "qualified", action: "q1", valueCents: 5000 })]);
  });

  it("skips what the platform could not use and says why", async () => {
    const t = await bootRevenue({ requiresConsent: "ad_data" });
    const id = await intake(t);
    await call(t, "outcome.record", { lead: id, kind: "won" });
    await tick(t);
    expect(t.sent).toEqual([]);
    expect((await report(t)).uploads).toEqual([expect.objectContaining({ kind: "won", sent: 0, skipped: { no_consent: 1 } })]);
  });

  it("reports a refused upload as failed", async () => {
    const t = await bootRevenue({ status: () => false });
    const id = await intake(t);
    await call(t, "outcome.record", { lead: id, kind: "won" });
    await tick(t);
    expect((await report(t)).uploads).toEqual([expect.objectContaining({ failed: 1, sent: 0 })]);
  });

  it("takes results from a CRM webhook and a CSV, matched by phone", async () => {
    const t = await bootRevenue();
    const id = await intake(t);
    const hook = await outcomes(t, JSON.stringify({ contact: { phone: "512-555-0142" }, stage: "closedwon", amount: "4,500" }));
    expect(hook.body.results).toEqual([expect.objectContaining({ row: 1, status: "recorded", leadId: id, queued: ["ads"] })]);
    const csv = await outcomes(t, 'contact.phone,stage,amount\n"(512) 555-0142",closedwon,4500\n512-555-9999,lost,\n512-555-0142,nurturing,\n512-555-0142,paid,soon\n', "text/csv");
    expect((csv.body.results as { status: string; reason?: string }[]).map((r) => r.reason ?? r.status)).toEqual(["duplicate", "not_found", "unmapped_kind", "value is not an amount"]);
    expect((await outcomes(t, "{}", "application/json", "wrong-key-0123456789")).status).toBe(401);
  });

  it("takes a result texted by a listed owner, and only by them", async () => {
    const t = await bootRevenue();
    const id = await intake(t);
    let n = 0;
    const say = async (from: string, body: string) => (await t.engine.inboundSms({ url: "https://leads.test/sms", headers: {}, rawBody: new URLSearchParams({ sid: `SM${++n}`, from, to: NUMBER, body }).toString() })).body;
    const ref = `L-${id.slice(-8)}`;
    expect(await say(OWNER, `won $4,500 ${ref}`)).toBe(`Recorded: won 4500.00 for ${ref}.`);
    expect(await say(OWNER, "won 4500")).toContain("Not recorded");
    expect(await say("+15125550199", `won 9999 ${ref}`)).toBe("");
    await tick(t);
    expect(t.sent).toEqual([expect.objectContaining({ kind: "won", valueCents: 450000 })]);
  });

  it("drops a queued upload when the person is erased", async () => {
    const t = await bootRevenue();
    const id = await intake(t);
    await call(t, "outcome.record", { lead: id, kind: "won" });
    await t.engine.erasePerson({ lead: id });
    await tick(t);
    expect(t.sent).toEqual([]);
    expect((await call(t, "outcome.record", { lead: id, kind: "paid" })).status).toBe(404);
  });
});
