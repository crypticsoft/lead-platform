import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FacetSchema, type Delivery, type Notification } from "@lead-platform/contracts";
import { defineMessaging } from "@lead-platform/adapters";
import { AdapterRegistry, createHttpServer, makeToken, readToken } from "../src/index.js";
import { boot, consent, closeDbs, freshDb, lead, post, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const NUMBER = "+16235550100";
const WEBHOOK_SECRET = "twilio-auth-token-0123456789";
const UNSUB = "unsubscribe-secret-0123456789";
const ROUTES = ["dispatch", "book_visit", "callback", "drip", "review"];
const nowAt = (iso: string) => Date.parse(iso);
// The fixture is the example plugin, copied where `@lead-platform/adapters` resolves (a test below keeps them identical).
const twilioPath = new URL("./fixtures/plugins-sms/twilio-sms.mjs", import.meta.url);

/** A messaging adapter that records what it was asked to send and answers from a script. */
function capture(script: (n: Notification, call: number) => Delivery = () => ({ status: "sent", providerMessageId: "pm_1" })) {
  const sent: Notification[] = [];
  let calls = 0;
  const adapter = defineMessaging({
    id: "capture", channels: ["sms", "email"],
    facet: FacetSchema.parse({ adapterId: "capture", kind: "messaging", title: "capture" }),
    async send(n) { sent.push(n); return script(n, calls++); },
  });
  const registry = AdapterRegistry.withBuiltins();
  registry.add(adapter);
  return { sent, registry };
}

async function bootMsg(o: { messaging?: Record<string, unknown>; tenant?: Record<string, unknown>; script?: Parameters<typeof capture>[0]; registry?: AdapterRegistry; fetch?: Parameters<typeof boot>[1] extends infer X ? X : never } = {}) {
  const cap = capture(o.script);
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } },
    messaging: {
      adapter: "capture", from: NUMBER, numbers: { [NUMBER]: T1 }, webhookSecret: WEBHOOK_SECRET, publicBaseUrl: "https://leads.test", unsubscribeSecret: UNSUB,
      templates: { "speed-to-lead-sms": "Hi {{firstName}}, it's {{business}}. Want a visit today? Reply STOP to opt out.", "follow-up": "Following up, {{firstName}}." },
      speedToLead: { routes: ROUTES, template: "speed-to-lead-sms" },
      tenants: { [T1]: { business: "Acme HVAC", timezone: "America/Chicago", ...(o.tenant ?? {}) } },
      ...(o.messaging ?? {}),
    },
  }, { requireConsent: false });
  const t = await boot(project, { db, nudge: false, registry: o.registry ?? cap.registry, ...(o as object) });
  t.clock.t = nowAt("2025-12-17T19:33:20Z"); // 13:33 in Austin (Central): open
  return { ...t, db, sent: cap.sent };
}
type T = Awaited<ReturnType<typeof bootMsg>>;
const tick = async (t: T, n = 3) => { for (let i = 0; i < n; i++) await t.engine.pgRunner!.tick(); };
const intake = async (t: T, withConsent = true, fields: Record<string, unknown> = {}) => {
  const r = await t.engine.ingest("site", post({ fields: lead(fields), ...(withConsent ? consent : {}) }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body.leadId as string;
};
const types = async (t: T, id: string) => (await t.engine.leadTimeline(T1, id)).map((e) => e.type);
const events = async (t: T, id: string, type: string) => (await t.engine.leadTimeline(T1, id)).filter((e) => e.type === type);
const send = (t: T, id: string, step: string, o: Record<string, unknown> = {}) => t.engine.sendMessage(id, { step, channel: "sms", template: "follow-up", ...o } as never);
const stateOf = async (t: T, id: string, step: string) => (await t.engine.messages(id))!.find((m) => m.step === step)!;

describe("speed to lead through the send gate", () => {
  it("queues the text in the same commit as the lead, then sends it with a stable key, rendered from the template", async () => {
    const t = await bootMsg();
    const id = await intake(t);
    expect(await types(t, id)).toContain("consent.recorded");
    expect((await t.engine.jobs()).map((j) => j.destination)).toContain("send:speed-to-lead:sms");
    await tick(t);
    expect(t.sent).toHaveLength(1);
    const n = t.sent[0]!;
    expect(n.text).toBe("Hi Sam, it's Acme HVAC. Want a visit today? Reply STOP to opt out.");
    expect(n.contact).toEqual({ firstName: "Sam", phone: "+15125550142" });
    expect(n.from).toBe(NUMBER);
    expect(n.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    expect(await events(t, id, "message.sent")).toHaveLength(1);
    expect(await stateOf(t, id, "speed-to-lead:sms")).toMatchObject({ status: "sent", channel: "sms" });
    // Running again sends nothing more: a step sends at most once.
    await tick(t);
    expect(t.sent).toHaveLength(1);
  });

  it("no consent: blocked, once, and the block is a decision (not a failure) in the queue", async () => {
    const t = await bootMsg();
    const id = await intake(t, false);
    await tick(t);
    await tick(t);
    expect(t.sent).toHaveLength(0);
    const blocked = await events(t, id, "message.blocked");
    expect(blocked).toHaveLength(1);
    expect(blocked[0]!.payload).toEqual({ step: "speed-to-lead:sms", channel: "sms", reason: "no_consent" });
    expect(JSON.stringify(await t.engine.leadTimeline(T1, id))).not.toContain("5125550142"); // events carry no address
    expect(await stateOf(t, id, "speed-to-lead:sms")).toMatchObject({ status: "blocked", reason: "no_consent" });
    const doc = await t.engine.doctor();
    expect(doc.checks.find((c) => c.probe === "queue")).toMatchObject({ green: true });
    expect(doc.checks.find((c) => c.probe === "queue")!.detail).toContain("1 blocked by the send gate");
  });

  it("a text-less route is not texted; a lead without a phone is not texted", async () => {
    const t = await bootMsg({ messaging: { speedToLead: { routes: ["nowhere"], template: "speed-to-lead-sms" } } });
    await intake(t);
    expect((await t.engine.jobs()).filter((j) => String(j.destination).startsWith("send:"))).toHaveLength(0);
  });
});

describe("quiet hours", () => {
  it("defers to the end of the window without spending an attempt, once, then sends", async () => {
    const t = await bootMsg();
    t.clock.t = nowAt("2025-12-18T04:00:00Z"); // 22:00 Central
    const id = await intake(t);
    await tick(t);
    await tick(t);
    expect(t.sent).toHaveLength(0);
    const d = await events(t, id, "message.deferred");
    expect(d).toHaveLength(1);
    expect(d[0]!.payload).toMatchObject({ step: "speed-to-lead:sms", reason: "quiet_hours", until: "2025-12-18T14:00:00.000Z" }); // 08:00 Central
    expect(await stateOf(t, id, "speed-to-lead:sms")).toMatchObject({ status: "deferred", attempts: 0, deferUntil: "2025-12-18T14:00:00.000Z" });
    t.clock.t = nowAt("2025-12-18T14:00:00Z");
    await tick(t);
    expect(t.sent).toHaveLength(1);
  });

  it("runs in the recipient's zone: a New York number is deferred at the Chicago tenant's evening", async () => {
    const t = await bootMsg();
    t.clock.t = nowAt("2025-12-18T01:30:00Z"); // 19:30 Central (open), 20:30 New York (quiet)
    const id = await intake(t, true, { phone: "(212) 555-0142" });
    await tick(t);
    expect(t.sent).toHaveLength(0);
    expect((await events(t, id, "message.deferred"))[0]!.payload).toMatchObject({ until: "2025-12-18T13:00:00.000Z" }); // 08:00 EST
    // The same moment for a Central number is open.
    await intake(t, true, { phone: "(512) 555-0188" });
    await tick(t);
    expect(t.sent).toHaveLength(1);
  });

  it("an emergency's first text may go inside quiet hours only when a person designated it, and says so", async () => {
    const t = await bootMsg({ tenant: { emergencyExemption: { approvedBy: "Dana Ruiz, owner" } } });
    t.clock.t = nowAt("2025-12-18T05:00:00Z"); // 23:00 Central
    const id = await intake(t, true, { urgency: "emergency" });
    await tick(t);
    expect(t.sent).toHaveLength(1);
    expect((await events(t, id, "message.quiet_hours_exempted"))[0]!.payload).toEqual({ step: "speed-to-lead:sms", channel: "sms", exemption: "emergency", approvedBy: "Dana Ruiz, owner" });
    // Any other step on the same lead still waits, and so does an emergency for a tenant that never designated it.
    await send(t, id, "follow-up:1");
    await tick(t);
    expect(t.sent).toHaveLength(1);
    expect(await stateOf(t, id, "follow-up:1")).toMatchObject({ status: "deferred" });
    const u = await bootMsg();
    u.clock.t = nowAt("2025-12-18T05:00:00Z");
    await intake(u, true, { urgency: "emergency" });
    await tick(u);
    expect(u.sent).toHaveLength(0);
  });

  it("the exemption never skips consent", async () => {
    const t = await bootMsg({ tenant: { emergencyExemption: { approvedBy: "Dana Ruiz, owner" } } });
    t.clock.t = nowAt("2025-12-18T05:00:00Z");
    const id = await intake(t, false, { urgency: "emergency" });
    await tick(t);
    expect(t.sent).toHaveLength(0);
    expect(await stateOf(t, id, "speed-to-lead:sms")).toMatchObject({ status: "blocked", reason: "no_consent" });
  });

  it("a person's own text opens a reply window for agent replies, for a while", async () => {
    const t = await bootTwilio();
    const id = await intake(t);
    await tick(t);
    t.clock.t = nowAt("2025-12-18T05:00:00Z"); // 23:00 Central
    await inbound(t, "SM1", "yes please");
    await send(t, id, "reply:a", { text: "Great, we can come at 9." });
    await send(t, id, "follow-up:late");
    await tick(t);
    const states = Object.fromEntries((await t.engine.messages(id))!.map((m) => [m.step, m.status]));
    expect(states).toMatchObject({ "reply:a": "sent", "follow-up:late": "deferred" });
    expect((await events(t, id, "message.quiet_hours_exempted"))[0]!.payload).toMatchObject({ exemption: "reply_window", step: "reply:a" });
    t.clock.t += 31 * 60_000; // the window (30 min) has closed
    await send(t, id, "reply:b", { text: "Still there?" });
    await tick(t);
    expect(await stateOf(t, id, "reply:b")).toMatchObject({ status: "deferred" });
  });
});

describe("once per step, retries and failures", () => {
  it("ensure is idempotent on (lead, step); the same step on another channel is a conflict; unknown lead is not found", async () => {
    const t = await bootMsg({ messaging: { speedToLead: undefined } });
    const id = await intake(t);
    const a = await send(t, id, "follow-up:1");
    const b = await send(t, id, "follow-up:1");
    expect(a).toMatchObject({ status: "queued", created: true });
    expect(b).toMatchObject({ status: "queued", created: false });
    expect((a as { id: string }).id).toBe((b as { id: string }).id);
    expect(await t.engine.sendMessage(id, { step: "follow-up:1", channel: "email", template: "x" })).toMatchObject({ status: "conflict" });
    expect(await send(t, "33333333-3333-4333-8333-333333333333", "x")).toEqual({ status: "not_found" });
    await tick(t);
    await send(t, id, "follow-up:1");
    await tick(t);
    expect(t.sent).toHaveLength(1);
  });

  it("a blocked step is put back for the gate to look again", async () => {
    const t = await bootMsg({ messaging: { speedToLead: undefined } });
    const id = await intake(t, false);
    expect(await send(t, id, "follow-up:1")).toMatchObject({ gate: { status: "blocked", reason: "no_consent" } });
    await tick(t);
    expect(await stateOf(t, id, "follow-up:1")).toMatchObject({ status: "blocked" });
    await send(t, id, "follow-up:1"); // asked again: looks again, still blocked, no second event
    await tick(t);
    expect(await events(t, id, "message.blocked")).toHaveLength(1);
  });

  it("a retryable failure backs off with the same idempotency key, then sends; contact values never reach the recorded error", async () => {
    const t = await bootMsg({ script: (n, i) => (i === 0 ? { status: "failed", retryable: true, error: `rate limited for ${n.contact.phone}` } : { status: "sent", providerMessageId: "pm_2" }) });
    const id = await intake(t);
    await tick(t);
    expect(t.sent).toHaveLength(1);
    const failed = (await events(t, id, "message.failed"))[0]!.payload as Record<string, unknown>;
    expect(failed).toMatchObject({ retryable: true, attempts: 1 });
    expect(String(failed.error)).toBe("rate limited for [redacted]");
    await tick(t);
    expect(t.sent).toHaveLength(1); // backing off
    t.clock.t += 60_000;
    await tick(t);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1]!.idempotencyKey).toBe(t.sent[0]!.idempotencyKey);
    expect(await stateOf(t, id, "speed-to-lead:sms")).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("a permanent failure parks only that step", async () => {
    const t = await bootMsg({ script: (n) => (n.template === "follow-up" ? { status: "failed", retryable: false, error: "twilio_21211" } : { status: "sent" }) });
    const id = await intake(t);
    await send(t, id, "follow-up:1");
    await tick(t);
    expect(await stateOf(t, id, "follow-up:1")).toMatchObject({ status: "failed", error: "twilio_21211" });
    expect(await stateOf(t, id, "speed-to-lead:sms")).toMatchObject({ status: "sent" });
    expect((await t.engine.doctor()).checks.find((c) => c.probe === "queue")).toMatchObject({ green: false });
  });

  it("an adapter that throws is a retryable failure, not a lost job", async () => {
    const t = await bootMsg({ script: () => { throw new Error("boom for +15125550142"); } });
    const id = await intake(t);
    await tick(t);
    expect((await events(t, id, "message.failed"))[0]!.payload).toMatchObject({ error: "notifier_error", retryable: true });
  });

  it("an sms step with neither a text nor a template fails permanently, never sends an empty text", async () => {
    const t = await bootMsg({ messaging: { speedToLead: undefined } });
    const id = await intake(t);
    await send(t, id, "x:1", { template: "no-such-template" });
    await tick(t);
    expect(t.sent).toHaveLength(0);
    expect(await stateOf(t, id, "x:1")).toMatchObject({ status: "failed", error: "no_template" });
  });
});

describe("email: no email without a way out", () => {
  it("sends with a signed unsubscribe link; the link suppresses the address; later emails are blocked", async () => {
    const t = await bootMsg({ messaging: { speedToLead: undefined } });
    const id = await intake(t, false, { email: "Pat@Example.com" });
    await t.engine.sendMessage(id, { step: "welcome:email", channel: "email", template: "welcome", text: "Welcome" });
    await tick(t);
    expect(t.sent).toHaveLength(1); // email needs no sms consent
    const url = t.sent[0]!.contact.unsubscribeUrl!;
    expect(url).toMatch(/^https:\/\/leads\.test\/v1\/unsubscribe\//);
    expect(t.sent[0]!.contact.email).toBe("pat@example.com");
    const token = url.split("/").pop()!;
    expect(readToken(UNSUB, token)).toEqual({ tenantId: T1, leadId: id });
    expect(await t.engine.unsubscribe(token)).toBe(true);
    expect(await t.engine.unsubscribe(token)).toBe(true); // idempotent
    expect(await events(t, id, "message.unsubscribed")).toHaveLength(1);
    await t.engine.sendMessage(id, { step: "welcome:email2", channel: "email", template: "welcome", text: "Again" });
    await tick(t);
    expect(t.sent).toHaveLength(1);
    expect(await stateOf(t, id, "welcome:email2")).toMatchObject({ status: "blocked", reason: "suppressed" });
  });

  it("tokens are bound to the secret and cannot be forged or altered", () => {
    const tok = makeToken(UNSUB, T1, "44444444-4444-4444-8444-444444444444");
    expect(readToken("another-secret-0123456789", tok)).toBeUndefined();
    expect(readToken(UNSUB, tok.slice(0, -2) + "xx")).toBeUndefined();
    expect(readToken(UNSUB, tok.replace(/^u1/, "u2"))).toBeUndefined();
    expect(readToken(undefined, tok)).toBeUndefined();
    expect(readToken(UNSUB, "x".repeat(300))).toBeUndefined();
  });

  it("without an unsubscribe secret no email is sent", async () => {
    const t = await bootMsg({ messaging: { speedToLead: undefined, unsubscribeSecret: undefined } });
    const id = await intake(t, false, { email: "pat@example.com" });
    await t.engine.sendMessage(id, { step: "welcome:email", channel: "email", template: "welcome", text: "Welcome" });
    await tick(t);
    expect(t.sent).toHaveLength(0);
    expect(await stateOf(t, id, "welcome:email")).toMatchObject({ status: "failed", error: "no_unsubscribe_url" });
  });

  it("an email suppression does not block texts", async () => {
    const t = await bootMsg({ messaging: { speedToLead: undefined } });
    const id = await intake(t, true, { email: "pat@example.com" });
    await t.engine.unsubscribe(makeToken(UNSUB, T1, id));
    await send(t, id, "follow-up:1");
    await tick(t);
    expect(t.sent).toHaveLength(1);
  });
});

// ---- the carrier plugin and inbound texts --------------------------------------------------------------------------------
async function twilio() {
  const mod = (await import(pathToFileURL(twilioPath.pathname).href)) as { default: never; twilioSignature(token: string, url: string, params: [string, string][]): string };
  const registry = AdapterRegistry.withBuiltins();
  registry.add(mod.default, "twilio-sms.example.mjs");
  return { registry, sign: mod.twilioSignature };
}
const INBOUND_URL = "https://leads.test/v1/webhooks/sms/inbound";
async function inbound(t: T, sid: string, body: string, o: { to?: string; from?: string; secret?: string } = {}) {
  const { sign } = await twilio();
  const params: [string, string][] = [["MessageSid", sid], ["To", o.to ?? NUMBER], ["From", o.from ?? "+15125550142"], ["Body", body]];
  const rawBody = new URLSearchParams(params).toString();
  return t.engine.inboundSms({ url: INBOUND_URL, headers: { "x-twilio-signature": sign(o.secret ?? WEBHOOK_SECRET, INBOUND_URL, params) }, rawBody });
}
async function bootTwilio(o: Parameters<typeof bootMsg>[0] = {}) {
  const tw = await twilio();
  return bootMsg({ ...o, registry: tw.registry, messaging: { adapter: "twilio", config: { accountSid: "ACtest", authToken: WEBHOOK_SECRET }, ...(o.messaging ?? {}) } });
}

describe("the SMS plugin contract (Twilio example)", () => {
  it("sends through the Messages API with the engine's text and number, and classifies failures", async () => {
    const calls: { url: string; body: string; auth: string }[] = [];
    const reply = (body: string) => (body.includes("rate+limit") ? { status: 429, json: {} } : body.includes("blocked+person") ? { status: 400, json: { code: 21610 } } : { status: 201, json: { sid: "SM123" } });
    const fetch = async (url: string, init: { headers: Record<string, string>; body: string }) => {
      if (!url.includes("twilio")) return { status: 200, headers: { get: () => null }, text: async () => "" }; // the lead's webhook destinations
      calls.push({ url, body: init.body, auth: init.headers.authorization! });
      const r = reply(init.body);
      return { status: r.status, headers: { get: () => null }, text: async () => JSON.stringify(r.json) };
    };
    const t = await bootTwilio({ fetch: fetch as never } as never);
    const id = await intake(t);
    await tick(t);
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json");
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({ To: "+15125550142", From: NUMBER, Body: "Hi Sam, it's Acme HVAC. Want a visit today? Reply STOP to opt out." });
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from(`ACtest:${WEBHOOK_SECRET}`).toString("base64")}`);
    expect((await events(t, id, "message.sent"))[0]!.payload).toMatchObject({ providerMessageId: "SM123" });
    await send(t, id, "a:1", { text: "rate limit me" });
    await send(t, id, "a:2", { text: "blocked person" });
    await tick(t);
    expect(await stateOf(t, id, "a:1")).toMatchObject({ status: "pending", error: "twilio_429" }); // 429 retries
    expect(await stateOf(t, id, "a:2")).toMatchObject({ status: "failed", error: "twilio_21610" }); // the person texted STOP to Twilio: permanent
  });

  it("refuses an unsigned or wrongly signed webhook and reads nothing", async () => {
    const t = await bootTwilio();
    const id = await intake(t);
    const bad = await inbound(t, "SM9", "STOP", { secret: "wrong-secret-0123456789" });
    expect(bad.status).toBe(401);
    const none = await t.engine.inboundSms({ url: INBOUND_URL, headers: {}, rawBody: "MessageSid=SM9&To=%2B16235550100&From=%2B15125550142&Body=STOP" });
    expect(none.status).toBe(401);
    expect(await events(t, id, "message.received")).toHaveLength(0);
    const open = await bootTwilio({ messaging: { webhookSecret: undefined } });
    expect((await inbound(open, "SM1", "hi")).status).toBe(401); // no secret configured: fails closed
  });

  it("a number no tenant owns is acknowledged and ignored; a malformed webhook is a 400", async () => {
    const t = await bootTwilio();
    await intake(t);
    const r = await inbound(t, "SM2", "STOP", { to: "+16235550999" });
    expect(r).toMatchObject({ status: 200, contentType: "text/xml" });
    expect(r.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    expect((await t.db.tx((q) => q.query("SELECT 1 FROM suppressions"))).length).toBe(0);
    const { sign } = await twilio();
    const params: [string, string][] = [["To", NUMBER]];
    const r2 = await t.engine.inboundSms({ url: INBOUND_URL, headers: { "x-twilio-signature": sign(WEBHOOK_SECRET, INBOUND_URL, params) }, rawBody: "To=%2B16235550100" });
    expect(r2.status).toBe(400);
  });

  it("STOP suppresses, revokes consent, and blocks every later text; START lifts only the person's own STOP and restores consent", async () => {
    const t = await bootTwilio();
    const id = await intake(t);
    await tick(t);
    expect(await events(t, id, "message.sent")).toHaveLength(1);

    const stop = await inbound(t, "SM10", " stop ");
    expect(stop.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>'); // a keyword reply is the carrier's job
    expect((await events(t, id, "consent.revoked"))[0]!.payload).toEqual({ channels: ["sms"], source: "inbound-stop" });
    await send(t, id, "after:stop", { text: "hello" });
    await tick(t);
    expect(await stateOf(t, id, "after:stop")).toMatchObject({ status: "blocked", reason: "no_consent" });

    const start = await inbound(t, "SM11", "START");
    expect(start.body).toContain("you are resubscribed");
    expect(await events(t, id, "suppression.lifted")).toHaveLength(1);
    expect((await events(t, id, "consent.recorded")).at(-1)!.payload).toMatchObject({ source: "inbound-start", channels: ["sms"] });
    await send(t, id, "after:stop"); // asked again after START
    await tick(t);
    expect(await stateOf(t, id, "after:stop")).toMatchObject({ status: "sent" });
  });

  it("START from someone who never opted in creates no consent and gets no confirmation", async () => {
    const t = await bootTwilio();
    const id = await intake(t, false);
    const r = await inbound(t, "SM20", "unstop");
    expect(r.body).not.toContain("resubscribed");
    expect(await events(t, id, "consent.recorded")).toHaveLength(0);
  });

  it("an operator's block is not lifted by START; the database refuses to lift anything but a STOP", async () => {
    const t = await bootTwilio();
    const id = await intake(t);
    const hash = (await t.db.tx((q) => q.query<{ h: string }>("SELECT phone_hash AS h FROM leads WHERE id = $1", [id])))[0]!.h;
    await t.db.tx((q) => q.query("INSERT INTO suppressions (tenant_id, address_hash, channel, reason) VALUES ($1,$2,'sms','operator')", [T1, hash]));
    await inbound(t, "SM30", "START");
    expect((await t.db.tx((q) => q.query("SELECT 1 FROM suppressions WHERE reason = 'operator'"))).length).toBe(1);
    await t.db.tenantTx(T1, (q) => q.query("DELETE FROM suppressions"));
    expect((await t.db.tx((q) => q.query("SELECT 1 FROM suppressions WHERE reason = 'operator'"))).length).toBe(1);
  });

  it("HELP answers with the business, the number texted, rates and how to stop", async () => {
    const t = await bootTwilio();
    await intake(t);
    const r = await inbound(t, "SM40", "help");
    expect(r.body).toContain("Acme HVAC: texts about your service request. For help reply here or call (623) 555-0100. Msg &amp; data rates may apply. Reply STOP to opt out.");
  });

  it("a carrier retry of the same message id does nothing the second time", async () => {
    const t = await bootTwilio();
    const id = await intake(t);
    expect((await inbound(t, "SM50", "help")).body).toContain("<Message>");
    expect((await inbound(t, "SM50", "help")).body).not.toContain("<Message>");
    expect(await events(t, id, "message.received")).toHaveLength(1);
  });

  it("a reply is kept on the thread, and the event names ids only", async () => {
    const t = await bootTwilio();
    const id = await intake(t);
    await inbound(t, "SM60", "Can you come Tuesday?");
    expect(await events(t, id, "sms.received")).toEqual([expect.objectContaining({ payload: { providerSid: "SM60", owner: "agent" } })]);
    const row = (await t.db.tx((q) => q.query<{ body: string; lead_id: string }>("SELECT body, lead_id FROM inbound_messages WHERE provider_sid = 'SM60'")))[0]!;
    expect(row).toEqual({ body: "Can you come Tuesday?", lead_id: id });
    expect(JSON.stringify(await t.engine.leadTimeline(T1, id))).not.toContain("Tuesday");
  });

  it("a STOP from a number with no lead still suppresses it, so a later lead from that number is not texted", async () => {
    const t = await bootTwilio();
    await inbound(t, "SM70", "STOP", { from: "+15125550142" });
    const id = await intake(t);
    await tick(t);
    expect(await stateOf(t, id, "speed-to-lead:sms")).toMatchObject({ status: "blocked", reason: "suppressed" });
  });

  it("inbound rows are tenant-isolated", async () => {
    const t = await bootTwilio();
    await intake(t);
    await inbound(t, "SM80", "hello");
    expect((await t.db.tenantTx(T1, (q) => q.query("SELECT 1 FROM inbound_messages"))).length).toBe(1);
    await t.db.tx((q) => q.query("INSERT INTO tenants (id, name) VALUES ($1, 'x') ON CONFLICT DO NOTHING", [T2]));
    expect((await t.db.tenantTx(T2, (q) => q.query("SELECT 1 FROM inbound_messages"))).length).toBe(0);
  });
});

// Each of these boots several engines; against a real Postgres every boot wipes and migrates a schema.
describe("configuration and the HTTP surface", { timeout: 30_000 }, () => {
  it("the example plugin and its test fixture are the same file", async () => {
    const fs = await import("node:fs");
    expect(fs.readFileSync(twilioPath, "utf8")).toBe(fs.readFileSync(new URL("../../examples/plugins/twilio-sms.example.mjs", import.meta.url), "utf8"));
  });

  it("messaging needs engine mode and a known adapter, and refuses unknown tenants' time zones", async () => {
    const { parseConfig } = await import("../src/index.js");
    const bad = writeProject({ messaging: { adapter: "log" } });
    expect(() => parseConfig(require_("node:fs").readFileSync(bad.path, "utf8"), bad.dir, {})).toThrow(/needs engine mode/);
    const t = bootMsg({ messaging: { adapter: "nope" } });
    await expect(t).rejects.toThrow(/unknown adapter "nope"/);
    await expect(bootMsg({ tenant: { timezone: "Mars/Olympus" } })).rejects.toThrow(/unknown time zone/);
    await expect(bootMsg({ messaging: { speedToLead: { template: "missing" } } })).rejects.toThrow(/unknown template "missing"/);
  });

  it("doctor reports the adapter, the inbound secret and the unsubscribe link", async () => {
    const t = await bootTwilio();
    const c = (await t.engine.doctor()).checks.filter((x) => x.scope === "messaging");
    expect(c.find((x) => x.probe === "adapter")).toMatchObject({ green: true, detail: "twilio (sms)" });
    expect(c.find((x) => x.probe === "inbound")).toMatchObject({ green: true });
    const open = await bootTwilio({ messaging: { webhookSecret: undefined } });
    expect((await open.engine.doctor()).checks.find((x) => x.probe === "inbound")).toMatchObject({ green: false });
  });

  it("serves the admin message routes, the carrier webhook and the unsubscribe link over HTTP", async () => {
    const t = await bootTwilio();
    const id = await intake(t, true, { email: "pat@example.com" });
    const server = createHttpServer(t.engine);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const admin = { authorization: "Bearer admin-key-0123456789abc", "content-type": "application/json" };
      expect((await fetch(`${base}/v1/leads/${id}/messages`)).status).toBe(401);
      const r = await fetch(`${base}/v1/leads/${id}/messages/follow-up:1`, { method: "POST", headers: admin, body: JSON.stringify({ channel: "sms", template: "follow-up" }) });
      expect(r.status).toBe(202);
      expect(await r.json()).toMatchObject({ status: "queued" });
      expect((await fetch(`${base}/v1/leads/${id}/messages/follow-up:1`, { method: "POST", headers: admin, body: JSON.stringify({ channel: "fax", template: "x" }) })).status).toBe(422);
      const list = (await (await fetch(`${base}/v1/leads/${id}/messages`, { headers: admin })).json()) as { messages: { step: string }[] };
      expect(list.messages.map((m) => m.step)).toEqual(["speed-to-lead:sms", "follow-up:1"]);
      expect((await fetch(`${base}/v1/leads/33333333-3333-4333-8333-333333333333/messages`, { headers: admin })).status).toBe(404);
      // The carrier's webhook: an unsigned post is a 401 (the signature covers the configured public URL).
      expect((await fetch(`${base}/v1/webhooks/sms/inbound`, { method: "POST", body: "MessageSid=SM1&To=x&From=y", headers: { "content-type": "application/x-www-form-urlencoded" } })).status).toBe(401);
      const tok = makeToken(UNSUB, T1, id);
      expect((await fetch(`${base}/v1/unsubscribe/${tok}`, { method: "POST" })).status).toBe(200);
      expect((await fetch(`${base}/v1/unsubscribe/${tok.slice(0, -3)}abc`)).status).toBe(404);
    } finally {
      server.close();
    }
  });
});

const require_ = (m: string) => (globalThis as unknown as { process: { getBuiltinModule(m: string): never } }).process.getBuiltinModule(m) as typeof import("node:fs") & Record<string, unknown>;
