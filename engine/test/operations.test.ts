import { afterEach, describe, expect, it } from "vitest";
import { FacetSchema, type AgentRequest, type Notification } from "@lead-platform/contracts";
import { defineAgent, defineMessaging } from "@lead-platform/adapters";
import { flowAlerts } from "@lead-platform/kernel";
import { AdapterRegistry, invoke } from "../src/index.js";
import { boot, closeDbs, consent, freshDb, lead, NOW, post, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const NUMBER = "+16235550100";
const hours = { mon: ["08:00-17:00"], tue: ["08:00-17:00"], wed: ["08:00-17:00"], thu: ["08:00-17:00"], fri: ["08:00-17:00"], sat: ["08:00-17:00"], sun: ["08:00-17:00"] };

async function bootOps() {
  const model: { say: () => Promise<string> } = { say: async () => "Which day suits you?" };
  const prompts: AgentRequest[] = [];
  const texts: Notification[] = [];
  const registry = AdapterRegistry.withBuiltins();
  registry.add(defineMessaging({ id: "capture-sms", channels: ["sms"], facet: FacetSchema.parse({ adapterId: "capture-sms", kind: "messaging", title: "capture" }), async send(n) { texts.push(n); return { status: "sent" }; } }));
  registry.add(defineAgent({ id: "scripted", facet: FacetSchema.parse({ adapterId: "scripted", kind: "agent", title: "scripted" }), async respond(req) { prompts.push(req); return { text: await model.say() }; } }));
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } },
    destinations: { audit: { kind: "log" } },
    routes: Object.fromEntries(["dispatch", "book_visit", "callback", "drip", "review"].map((d) => [d, ["audit"]])),
    messaging: { adapter: "capture-sms", from: NUMBER, numbers: { [NUMBER]: T1 } },
    engagement: { tenants: { [T1]: { defaultAssignee: "queue:front-desk" } } },
    booking: { calendars: { main: { tenant: T1, timezone: "America/Phoenix", hours, slotStepMinutes: 60, durationMinutes: 60, minNoticeMinutes: 60, horizonDays: 14, services: { install: {} } } } },
    agent: { adapter: "scripted" },
    chat: { secret: "chat-secret-0123456789", sources: ["site"], maxMessages: 3 },
  }, { requireConsent: false });
  const t = await boot(project, { db, nudge: false, registry });
  return { ...t, db, model, prompts, texts };
}
type T = Awaited<ReturnType<typeof bootOps>>;

const submit = async (t: T, fields: Record<string, unknown> = {}, attribution: Record<string, unknown> = {}) => {
  const r = await t.engine.ingest("site", post({ fields: lead(fields), attribution, ...consent }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body as { leadId: string; chatToken?: string; deduped: boolean };
};
const tick = async (t: T) => { for (let i = 0; i < 3; i++) await t.engine.pgRunner!.tick(); };
const call = async (t: T, name: string, input: unknown = {}) => (await invoke(t.engine, name, input, "operator")).body as any;
const step = (board: any, id: string) => board.steps.find((s: any) => s.id === id)?.status;

describe("readiness", () => {
  it("is green only where something proved it", async () => {
    const t = await bootOps();
    const before = await call(t, "readiness.get");
    expect(before.ready).toBe(false);
    expect([step(before, "database"), step(before, "source:site"), step(before, "destination:audit"), step(before, "owner")]).toEqual(["green", "unproven", "green", "red"]); // the log destination's read probe already proves it
    await submit(t);
    await tick(t);
    await t.db.tx((q) => q.query("INSERT INTO members (tenant_id, role, chat_identities) VALUES ($1,'owner','{}')", [T1]));
    const after = await call(t, "readiness.get");
    expect([step(after, "source:site"), step(after, "owner"), step(after, "messaging")]).toEqual(["green", "green", "unproven"]);
  });
});

describe("monitor", () => {
  it("alerts on a silent source and a collapsed one, not on a quiet night", () => {
    const h = 3_600_000;
    const base = { now: NOW, parked: 0, overdue: 0, uploadsFailed: 0 };
    expect(flowAlerts({ ...base, sources: [{ source: "a", lastAt: NOW - 5 * h, day: 20, prior: 280 }] })).toEqual([]);
    expect(flowAlerts({ ...base, sources: [{ source: "a", lastAt: NOW - 8 * h, day: 14, prior: 280 }] })[0]!.kind).toBe("source_silent");
    expect(flowAlerts({ ...base, sources: [{ source: "a", lastAt: NOW - h, day: 3, prior: 280 }] })[0]!.kind).toBe("volume_drop");
    expect(flowAlerts({ ...base, parked: 2, sources: [] })[0]!.kind).toBe("deliveries_parked");
  });

  it("is quiet for a healthy tenant", async () => {
    const t = await bootOps();
    await submit(t);
    await tick(t);
    expect(await call(t, "monitor.check")).toEqual({ ok: true, alerts: [] });
  });
});

describe("quality ledger", () => {
  it("counts junk and sales by keyword and suggests only what never sold", async () => {
    const t = await bootOps();
    for (let i = 0; i < 6; i++) await submit(t, { phone: `512-555-01${50 + i}`, email: `a${i}@mailinator.com` }, { utm_term: "free ac" });
    const good = await submit(t, { phone: "512-555-0170", email: "g@example.com" }, { utm_term: "ac install" });
    await call(t, "outcome.record", { lead: good.leadId, kind: "won", valueCents: 500 });
    const r = await call(t, "quality.ledger", { by: "keyword", minLeads: 5 });
    expect(r.rows.find((x: any) => x.key === "ac install")).toMatchObject({ leads: 1, junk: 0, won: 1, wonCents: 500 });
    expect(r.suggestions).toEqual([{ action: "negative_keyword", value: "free ac", evidence: { leads: 6, junk: 6, junkRate: 1 } }]);
  });
});

describe("web chat", () => {
  it("answers the person who sent the form, and keeps the thread with the lead", async () => {
    const t = await bootOps();
    const made = await submit(t);
    expect(made.chatToken).toBeTruthy();
    // The same person again: no token, or anyone who knew a phone number could read the thread.
    expect((await submit(t)).chatToken).toBeUndefined();
    const r = await t.engine.chatMessage({ token: made.chatToken, text: "Can you come this week?" });
    expect(r.body).toEqual({ text: "Which day suits you?", handoff: false });
    expect(t.prompts[0]!.prompt).toContain("Can you come this week?");
    const thread = await call(t, "lead.conversation", { lead: made.leadId });
    expect(thread.messages.map((m: any) => m.text)).toEqual(["Can you come this week?", "Which day suits you?"]);
    const exported = await call(t, "lead.export", { lead: made.leadId });
    expect(exported.leads[0].chat).toHaveLength(2);
    await call(t, "lead.erase", { lead: made.leadId });
    expect((await t.engine.chatMessage({ token: made.chatToken, text: "hello" })).status).toBe(404);
  });

  it("refuses a forged or expired token and caps the conversation", async () => {
    const t = await bootOps();
    const made = await submit(t);
    const say = async (token: unknown, text = "hi") => (await t.engine.chatMessage({ token, text })).status;
    expect(await say(`${made.chatToken}x`)).toBe(401);
    expect(await say(made.chatToken!.replace(made.leadId, "22222222-2222-4222-8222-222222222222"))).toBe(401);
    expect([await say(made.chatToken), await say(made.chatToken), await say(made.chatToken)]).toEqual([200, 200, 200]);
    expect(await say(made.chatToken)).toBe(429);
    t.clock.t += 25 * 3_600_000;
    expect(await say(made.chatToken)).toBe(401);
  });

  it("hands to a person when the agent fails, and stays out after", async () => {
    const t = await bootOps();
    const made = await submit(t);
    t.model.say = async () => { throw new Error("model down"); };
    expect((await t.engine.chatMessage({ token: made.chatToken, text: "hi" })).body).toMatchObject({ handoff: true });
    expect((await call(t, "handoff.list")).handoffs).toHaveLength(1);
  });
});
