import { describe, expect, it } from "vitest";
import { verify } from "@lead-platform/adapters";
import { BODY_KEY, boot, consent, HMAC_SECRET, hmacB64, hmacHex, KEY, lead, post, SECRET, writeProject } from "./helpers.js";

/** Phase 1 gate, part 1: 5 source types in, 3 destinations out, signed and idempotent. */
describe("sources in", () => {
  it("canonical JSON with an API key", async () => {
    const t = await boot();
    const r = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ deduped: false, deliveries: { crm: "queued", audit: "queued" } });
  });

  it("generic urlencoded form post, with consent_<id>=<text version> and attribution", async () => {
    const t = await boot();
    const r = await t.engine.ingest("web", post({ ...lead({ homeowner: "true" }), consent_sms_calls: "tcpa-2026-03", gclid: "G123", utm_source: "google" }, undefined, true));
    expect(r.status).toBe(202);
    await t.engine.runner.idle();
    const sent = JSON.parse(t.calls.find((c) => c.url.includes("crm.test"))!.body);
    expect(sent.data.attribution).toMatchObject({ gclid: "G123", utm: { utm_source: "google" } });
    expect(Object.keys(sent.data.consent)).toEqual(["sms_calls"]);
    // Consent evidence is server-authored.
    expect(sent.data.consent.sms_calls).toMatchObject({ source: "web", ip: "203.0.113.9", textVersion: "tcpa-2026-03" });
    expect(sent.data.consent.sms_calls.textHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("HMAC-signed partner source; a bad signature is 401; imports cannot create consent", async () => {
    const t = await boot();
    const body = { ...lead(), consent_sms_calls: "tcpa-2026-03" };
    const raw = JSON.stringify(body);
    const ok = await t.engine.ingest("partner", { ...post(body, { "x-signature": hmacHex(HMAC_SECRET, raw) }) });
    expect(ok.status).toBe(202);
    expect(ok.body.consentNotes).toEqual([{ id: "sms_calls", reason: "source_not_consent_eligible" }]);
    const bad = await t.engine.ingest("partner", post(body, { "x-signature": "00" }));
    expect(bad.status).toBe(401);
  });

  it("Google Ads lead form: body key auth, key never forwarded, column data mapped", async () => {
    const t = await boot();
    const body = {
      google_key: BODY_KEY, lead_id: "gl-1", gcl_id: "GCL9",
      user_column_data: [
        { column_id: "first_name", string_value: "Pat" }, { column_id: "phone", string_value: "512-555-0199" },
        { column_id: "zip", string_value: "78701" }, { column_id: "service", string_value: "install" },
        { column_id: "urgency", string_value: "this_week" }, { column_id: "homeowner", string_value: "true" },
      ],
    };
    const r = await t.engine.ingest("google", post(body, {}));
    expect(r.status).toBe(202);
    await t.engine.runner.idle();
    expect(t.calls.map((c) => c.body).join()).not.toContain(BODY_KEY);
  });

  it("Typeform webhook: base64 HMAC with the sha256= prefix, answers mapped by ref", async () => {
    const t = await boot();
    const ans = (ref: string, type: string, v: unknown) => ({ field: { ref }, type, [type]: v });
    const body = { form_response: { token: "tf-1", answers: [ans("first_name", "text", "Lee"), ans("phone", "text", "512-555-0188"), ans("zip", "text", "78701"), ans("service", "text", "install"), ans("urgency", "text", "this_week"), ans("homeowner", "text", "true")] } };
    const raw = JSON.stringify(body);
    const r = await t.engine.ingest("typeform", { ...post(body, { "typeform-signature": hmacB64(HMAC_SECRET, raw) }) });
    expect(r.status).toBe(202);
  });

  it("a required consent that a source cannot create is a 422 that says why", async () => {
    const t = await boot(writeProject({}, { requireConsent: true }));
    const body = { ...lead(), consent_sms_calls: "tcpa-2026-03" };
    const r = await t.engine.ingest("partner", { ...post(body, { "x-signature": hmacHex(HMAC_SECRET, JSON.stringify(body)) }) });
    expect(r.status).toBe(422);
    expect((r.body.issues as { path: string }[]).map((i) => i.path)).toContain("consent.sms_calls");
    expect(r.body.consentNotes).toEqual([{ id: "sms_calls", reason: "source_not_consent_eligible" }]);
    const ok = await t.engine.ingest("web", post({ ...body }, undefined, true));
    expect(ok.status).toBe(202);
  });

  it("an invalid lead is 422 with field paths, and nothing is delivered", async () => {
    const t = await boot();
    const r = await t.engine.ingest("web", post({ ...lead({ zip: "abc" }) }, undefined, true));
    expect(r.status).toBe(422);
    expect((r.body.issues as { path: string }[]).map((i) => i.path)).toContain("fields.zip");
    await t.engine.runner.idle();
    expect(t.calls).toHaveLength(0);
  });
});

describe("destinations out: signed and idempotent", () => {
  it("signs with Standard Webhooks and sends a stable idempotency key", async () => {
    const t = await boot();
    const r = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await t.engine.runner.idle();
    const call = t.calls[0]!;
    expect(verify(SECRET, call.headers, call.body, t.clock.t)).toBe(true);
    expect(call.headers["idempotency-key"]).toBe(`${r.body.leadId}:crm:lead.created`);
    expect(JSON.parse(call.body).data.leadId).toBe(r.body.leadId);
  });

  it("a retry after a 503 reuses the same idempotency key and waits out Retry-After", async () => {
    const t = await boot(undefined, { statuses: [{ status: 503, retryAfter: "120" }, 200] });
    await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    await new Promise((r) => setTimeout(r, 20));
    expect(t.calls).toHaveLength(1);
    t.clock.t += 60_000; // before Retry-After
    t.engine.runner.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.calls).toHaveLength(1);
    t.clock.t += 120_000;
    t.engine.runner.tick();
    await t.engine.runner.idle();
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.headers["idempotency-key"]).toBe(t.calls[0]!.headers["idempotency-key"]);
  });

  it("the same Idempotency-Key replays the stored response and sends nothing twice", async () => {
    const t = await boot();
    const req = post({ fields: lead(), ...consent });
    const a = await t.engine.ingest("site", req, "k-1");
    const b = await t.engine.ingest("site", req, "k-1");
    await t.engine.runner.idle();
    expect(b.body).toEqual(a.body);
    expect(b.headers?.["idempotent-replay"]).toBe("true");
    expect(t.calls.filter((c) => c.url.includes("crm.test"))).toHaveLength(1);
    const reused = await t.engine.ingest("site", post({ fields: lead({ zip: "78702" }) }), "k-1");
    expect(reused.status).toBe(422);
  });

  it("the same person within the window is a duplicate, not a second delivery", async () => {
    const t = await boot();
    const a = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    const b = await t.engine.ingest("site", post({ fields: lead({ first_name: "Samuel" }), ...consent }));
    expect(b.body).toMatchObject({ deduped: true, leadId: a.body.leadId });
  });

  it("a sync destination that fails returns 502 and the caller's retry keeps the same lead id", async () => {
    const p = writeProject({ destinations: { crm: { kind: "webhook", url: "https://crm.test/hook", secret: SECRET, mode: "sync" }, audit: { kind: "log", mode: "async" } } });
    const t = await boot(p, { statuses: [503, 200] });
    const first = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    expect(first.status).toBe(502);
    const second = await t.engine.ingest("site", post({ fields: lead(), ...consent }));
    expect(second.status).toBe(202);
    expect(second.body.leadId).toBe(first.body.leadId);
    expect(t.calls[1]!.headers["idempotency-key"]).toBe(t.calls[0]!.headers["idempotency-key"]);
  });

  it("requiresConsent skips a destination when the lead has no consent for it", async () => {
    const p = writeProject({ destinations: { crm: { kind: "webhook", url: "https://crm.test/hook", mode: "async", requiresConsent: "sms_calls" }, audit: { kind: "log", mode: "async" } } });
    const t = await boot(p);
    const r = await t.engine.ingest("site", post({ fields: lead() }));
    expect((r.body.deliveries as Record<string, string>).crm).toBe("skipped:no_consent");
  });
});

describe("intake.validate previews the route", () => {
  it("shows tier, destination and where it would be delivered, and stores nothing", async () => {
    const t = await boot();
    const r = await t.engine.ingest("site", post({ fields: lead({ urgency: "emergency" }), ...consent }), undefined);
    const v = await t.engine.ingest("site", { ...post({ fields: lead({ urgency: "emergency", phone: "(512) 555-0177" }), ...consent }), dryRun: true });
    expect(r.status).toBe(202);
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ valid: true, route: { destination: "dispatch", reasonCodes: ["RT_EMERGENCY_DISPATCH"], deliveries: { crm: "async", audit: "async" } }, wouldDedupe: false });
    await t.engine.runner.idle();
    expect(t.calls.filter((c) => c.url.includes("crm.test"))).toHaveLength(1); // only the real one
  });

  it("returns the issues for an invalid lead without a 4xx", async () => {
    const t = await boot();
    const v = await t.engine.ingest("site", { ...post({ fields: lead({ zip: "abc" }) }), dryRun: true });
    expect(v.status).toBe(200);
    expect(v.body.valid).toBe(false);
  });
});

it("sources: unknown source, wrong key, rate limit", async () => {
  const t = await boot(writeProject({ server: { port: 0, hashSalt: "salt-0123456789abcdef", rateLimit: { perMinute: 2 } } }));
  expect((await t.engine.ingest("nope", post({}))).status).toBe(404);
  expect((await t.engine.ingest("site", post({ fields: lead() }, { authorization: "Bearer wrong-wrong-wrong-wrong" }))).status).toBe(401);
  const codes: number[] = [];
  for (let i = 0; i < 4; i++) codes.push((await t.engine.ingest("site", post({ fields: lead({ phone: `(512) 555-01${10 + i}` }), ...consent }))).status);
  expect(codes).toContain(429);
  void KEY;
});

it("a destination with just a url is a signed webhook by default", async () => {
  const t = await boot(writeProject({ destinations: { crm: { url: "https://crm.test/hook", secret: SECRET, mode: "async" } }, routes: Object.fromEntries(["dispatch", "book_visit", "callback", "drip", "review"].map((d) => [d, ["crm"]])) }));
  await t.engine.ingest("site", post({ fields: lead(), ...consent }));
  await t.engine.runner.idle();
  expect(verify(SECRET, t.calls[0]!.headers, t.calls[0]!.body, t.clock.t)).toBe(true);
});
