import { afterEach, describe, expect, it } from "vitest";
import { type FetchLike } from "@lead-platform/contracts";
import { invoke } from "../src/index.js";
import { boot, closeDbs, consent, freshDb, lead, post, SECRET, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const NUMBER = "+16235550100";
const DAY = 86_400_000;

async function bootPrivacy(o: { crm?: Record<string, unknown>; retention?: Record<string, unknown> } = {}) {
  const posts: { event: string; data: any }[] = [];
  const fetch: FetchLike = async (_url, init) => {
    posts.push(JSON.parse(init.body));
    return { status: 200, headers: { get: () => null }, text: async () => "" };
  };
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    server: { port: 0, host: "127.0.0.1", hashSalt: "salt-0123456789abcdef", adminKey: "admin-key-0123456789abcdef", agentKey: "agent-key-0123456789abcdef" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } },
    messaging: { adapter: "mock", from: NUMBER, numbers: { [NUMBER]: T1 }, publicBaseUrl: "https://leads.test", tenants: { [T1]: { business: "Acme", timezone: "America/Chicago" } } },
    destinations: { crm: { kind: "webhook", url: "https://crm.test/hook", secret: SECRET, ...(o.crm ?? {}) }, audit: { kind: "log" } },
    ...(o.retention ? { retention: o.retention } : {}),
  }, { requireConsent: false });
  const t = await boot(project, { db, nudge: false, fetch });
  return { ...t, db, posts };
}
type T = Awaited<ReturnType<typeof bootPrivacy>>;

const tick = async (t: T) => { for (let i = 0; i < 4; i++) await t.engine.pgRunner!.tick(); };
const intake = async (t: T, fields: Record<string, unknown> = {}, run = true) => {
  const r = await t.engine.ingest("site", post({ fields: lead({ email: "sam@example.com", ...fields }), ...consent }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  if (run) await tick(t);
  return r.body.leadId as string;
};
const act = (t: T, name: string, input: Record<string, unknown>, caller: "operator" | "agent" = "operator") => invoke(t.engine, name, input, caller);
const everything = async (t: T) => JSON.stringify(await t.db.tx(async (q) => [
  await q.query("SELECT * FROM leads"), await q.query("SELECT * FROM events"), await q.query("SELECT * FROM jobs"), await q.query("SELECT * FROM tasks"), await q.query("SELECT * FROM bookings"), await q.query("SELECT * FROM inbound_messages"), await q.query("SELECT * FROM suppressions"),
]));

describe("export and erasure", () => {
  it("is for a person, not an agent", async () => {
    const t = await bootPrivacy();
    const id = await intake(t);
    for (const name of ["lead.export", "lead.erase"]) expect(await act(t, name, { lead: id }, "agent")).toMatchObject({ status: 403, body: { code: "human_required" } });
    expect(await act(t, "lead.erase", { lead: id, phone: "+15125550142" })).toMatchObject({ status: 422 });
  });

  it("exports everything about a person, by lead, phone or email", async () => {
    const t = await bootPrivacy();
    const id = await intake(t);
    for (const who of [{ lead: id }, { phone: "(512) 555-0142" }, { email: "SAM@example.com" }]) {
      const r = await act(t, "lead.export", who);
      expect(r.status).toBe(200);
      const [one] = (r.body as { leads: any[] }).leads;
      expect(one.lead.id).toBe(id);
      expect(JSON.stringify(one.lead.contact)).toContain("sam@example.com");
      expect(one.events.map((e: { type: string }) => e.type)).toContain("lead.received");
    }
  });

  it("erases the person's data, keeps the decision, tells the destination, and never contacts them again", async () => {
    const t = await bootPrivacy();
    const id = await intake(t);
    await t.engine.sendMessage(id, { step: "hello", channel: "sms", template: "custom", text: "Hi Sam", author: "person" });
    await tick(t);
    t.posts.length = 0;

    const r = await act(t, "lead.erase", { phone: "+15125550142" });
    expect(r.body).toEqual({ erased: [id], notified: ["crm"], manual: ["audit"], unsentOptOuts: [] });
    await tick(t);
    expect(t.posts).toEqual([{ event: "lead.erased", data: { leadId: id } }]);
    const all = await everything(t);
    for (const secret of ["sam@example.com", "5550142", "Hi Sam"]) expect(all).not.toContain(secret);
    const [row] = await t.db.tx((q) => q.query<{ score: number; tier: string }>("SELECT score, tier FROM leads"));
    expect(row!.tier).toBeTruthy();
    expect((await t.engine.leadTimeline(T1, id)).map((e) => e.type)).toEqual(expect.arrayContaining(["lead.scored", "lead.erased", "erasure.sent"]));
    expect((await act(t, "lead.erase", { lead: id })).body).toMatchObject({ erased: [] });

    // The email their lead carried is suppressed too, though they were named by phone.
    expect((await t.db.tx((q) => q.query<{ channel: string }>("SELECT channel FROM suppressions ORDER BY channel"))).map((r) => r.channel)).toEqual(["call", "email", "sms"]);
    const again = await intake(t);
    const send = await t.engine.sendMessage(again, { step: "hi", channel: "sms", template: "custom", text: "Hello", author: "person" });
    expect(send).toMatchObject({ status: "queued" });
    await tick(t);
    expect(await t.engine.messages(again)).toEqual(expect.arrayContaining([expect.objectContaining({ step: "hi", status: "blocked" })]));
  });

  it("does not deliver a lead erased before it was sent", async () => {
    const t = await bootPrivacy();
    const id = await intake(t, {}, false);
    const r = await act(t, "lead.erase", { lead: id });
    expect(r.body).toMatchObject({ erased: [id], notified: [], manual: [] });
    await tick(t);
    expect(t.posts).toEqual([]);
  });

  it("leaves a destination to a person when it is told not to send erasures", async () => {
    const t = await bootPrivacy({ crm: { erasures: false } });
    const id = await intake(t);
    expect((await act(t, "lead.erase", { lead: id })).body).toMatchObject({ notified: [], manual: expect.arrayContaining(["crm", "audit"]) });
  });
});

describe("retention", () => {
  it("erases only leads past the limit, sends nothing and suppresses nobody", async () => {
    const t = await bootPrivacy({ retention: { days: 30 } });
    const old = await intake(t);
    t.clock.t += 31 * DAY;
    const fresh = await intake(t, { phone: "(512) 555-0143", email: "kim@example.com" });
    t.posts.length = 0;
    expect(await t.engine.purge()).toEqual({ erased: 1 });
    expect(await t.engine.purge()).toEqual({ erased: 0 });
    await tick(t);
    expect(t.posts).toEqual([]);
    expect(await t.db.tx((q) => q.query("SELECT 1 FROM suppressions"))).toEqual([]);
    const rows = await t.db.tx((q) => q.query<{ id: string; gone: boolean }>("SELECT id, erased_at IS NOT NULL AS gone FROM leads"));
    expect(Object.fromEntries(rows.map((r) => [r.id, r.gone]))).toEqual({ [old]: true, [fresh]: false });
  });

  it("keeps everything without a limit", async () => {
    const t = await bootPrivacy();
    await intake(t);
    t.clock.t += 3650 * DAY;
    expect(await t.engine.purge()).toEqual({ erased: 0 });
  });
});
