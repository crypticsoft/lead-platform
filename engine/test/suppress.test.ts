import { afterEach, describe, expect, it } from "vitest";
import { FacetSchema, type FetchLike } from "@lead-platform/contracts";
import { defineMessaging, verify } from "@lead-platform/adapters";
import { AdapterRegistry, makeToken } from "../src/index.js";
import { boot, closeDbs, consent, freshDb, lead, post, SECRET, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const NUMBER = "+16235550100";
const UNSUB = "unsubscribe-secret-0123456789";
const PHONE = "+15125550142";

async function bootOptOut(o: { crm?: Record<string, unknown> } = {}) {
  const registry = AdapterRegistry.withBuiltins();
  registry.add(defineMessaging({
    id: "capture", channels: ["sms", "email"], facet: FacetSchema.parse({ adapterId: "capture", kind: "messaging", title: "capture" }),
    async send() { return { status: "sent" }; },
    inbound: {
      verify: (req) => Object.fromEntries(new URLSearchParams(req.rawBody)),
      parse: (f: Record<string, string>) => ({ messageId: f.sid!, from: f.from!, to: f.to!, body: f.body! }),
      reply: () => ({ contentType: "text/plain", body: "" }),
    },
  }));
  const posts: { headers: Record<string, string>; body: string; event: string; data: any }[] = [];
  const down = { events: new Set<string>() };
  const fetch: FetchLike = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    const failed = down.events.has(parsed.event);
    if (!failed) posts.push({ headers: init.headers, body: init.body, ...parsed });
    return { status: failed ? 400 : 200, headers: { get: () => null }, text: async () => "" };
  };
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } },
    messaging: { adapter: "capture", from: NUMBER, numbers: { [NUMBER]: T1 }, webhookSecret: "secret-0123456789abcdef", publicBaseUrl: "https://leads.test", unsubscribeSecret: UNSUB, tenants: { [T1]: { business: "Acme", timezone: "America/Chicago" } } },
    destinations: {
      crm: { kind: "webhook", url: "https://crm.test/hook", secret: SECRET, ...(o.crm ?? {}) },
      audit: { kind: "log" },
      unused: { kind: "webhook", url: "https://unused.test/hook" },
    },
  }, { requireConsent: false });
  const t = await boot(project, { db, nudge: false, registry, fetch });
  return { ...t, db, posts, down };
}
type T = Awaited<ReturnType<typeof bootOptOut>>;

const tick = async (t: T) => { for (let i = 0; i < 4; i++) await t.engine.pgRunner!.tick(); };
const intake = async (t: T, fields: Record<string, unknown> = {}) => {
  const r = await t.engine.ingest("site", post({ fields: lead(fields), ...consent }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  await tick(t);
  return r.body.leadId as string;
};
let n = 0;
const say = async (t: T, body: string, from = PHONE) => {
  t.clock.t += 1000;
  await t.engine.inboundSms({ url: "https://leads.test/sms", headers: {}, rawBody: new URLSearchParams({ sid: `SM${++n}`, from, to: NUMBER, body }).toString() });
  await tick(t);
};
const optOuts = (t: T) => t.posts.filter((p) => p.event.startsWith("suppression."));

describe("suppression fan-out", () => {
  it("tells a destination that was sent the lead about STOP and START, signed and in order", async () => {
    const t = await bootOptOut();
    const id = await intake(t);
    await say(t, "STOP");
    await say(t, "START");
    expect(optOuts(t).map((p) => [p.event, p.data])).toEqual([
      ["suppression.created", { action: "created", channel: "sms", reason: "stop_reply", address: PHONE, leadIds: [id] }],
      ["suppression.lifted", { action: "lifted", channel: "sms", reason: "stop_reply", address: PHONE, leadIds: [id] }],
    ]);
    const p = optOuts(t)[0]!;
    expect(verify(SECRET, p.headers, p.body, t.clock.t)).toBe(true);
    expect(JSON.stringify(p.headers)).not.toContain("suppress:"); // the job key, and the hash in it, stay in the engine
    expect(JSON.stringify(await t.db.tx((q) => q.query("SELECT payload FROM jobs WHERE kind = 'suppress'")))).not.toContain("555");
    expect((await t.engine.leadTimeline(T1, id)).filter((e) => e.type === "suppression.sent")).toHaveLength(2);
  });

  it("says nothing about a number whose lead no destination has", async () => {
    const t = await bootOptOut();
    await intake(t);
    await say(t, "STOP", "+15125550199");
    expect(optOuts(t)).toHaveLength(0);
  });

  it("tells the destination again when someone who opted out sends a new lead", async () => {
    const t = await bootOptOut();
    const first = await intake(t);
    await say(t, "STOP");
    t.clock.t += 2 * 3_600_000; // past the dedupe window
    const second = await intake(t);
    expect(second).not.toBe(first);
    const last = optOuts(t).at(-1)!;
    expect(optOuts(t)).toHaveLength(2);
    expect(last.data.leadIds.sort()).toEqual([first, second].sort());
  });

  it("respects `suppressions: false`", async () => {
    const t = await bootOptOut({ crm: { suppressions: false } });
    await intake(t);
    await say(t, "STOP");
    expect(optOuts(t)).toHaveLength(0);
  });

  it("parks a refused notice without holding up other people, and sends it on retry", async () => {
    const t = await bootOptOut();
    await intake(t);
    await intake(t, { phone: "(512) 555-0143" });
    t.down.events.add("suppression.created");
    await say(t, "STOP");
    const [parked] = await t.engine.jobs("parked");
    expect(parked).toMatchObject({ destination: "suppress:crm" });
    t.down.events.clear();
    await say(t, "STOP", "+15125550143");
    expect(optOuts(t).map((p) => p.data.address)).toEqual(["+15125550143"]);
    await t.engine.retryJob(parked!.id as string);
    await tick(t);
    expect(optOuts(t).map((p) => p.data.address)).toEqual(["+15125550143", PHONE]);
  });

  it("tells it about an email unsubscribe, once", async () => {
    const t = await bootOptOut();
    const id = await intake(t, { email: "sam@example.com" });
    const token = makeToken(UNSUB, T1, id);
    await t.engine.unsubscribe(token);
    await t.engine.unsubscribe(token);
    await tick(t);
    expect(optOuts(t).map((p) => p.data)).toEqual([{ action: "created", channel: "email", reason: "unsubscribe", address: "sam@example.com", leadIds: [id] }]);
  });
});
