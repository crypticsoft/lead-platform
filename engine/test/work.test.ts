import { afterEach, describe, expect, it } from "vitest";
import { FacetSchema, type Delivery, type Notification } from "@lead-platform/contracts";
import { defineMessaging } from "@lead-platform/adapters";
import { AdapterRegistry, createHttpServer, handleInboundSms } from "../src/index.js";
import { boot, closeDbs, consent, freshDb, lead, post, writeProject, NOW } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const NUMBER = "+16235550100";
const M1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const M2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MIN = 60_000;
const HOUR = 60 * MIN;
const FIXTURE_TEMPLATES = ["appointment-reminder", "lead-nurture", "no-show-recovery", "reactivation-offer", "seasonal-maintenance"];
const seqDir = new URL("./fixtures/sequences", import.meta.url).pathname;

const step = (id: string, wait: Record<string, string>, channel = "sms") => ({ id, wait, channel, template: "follow-up" });
const SEQ = { key: "follow", version: 1, name: "Follow up", purpose: "nurture", stopOn: ["replied", "booked"], steps: [step("one", { after: "PT1H" }), step("two", { after: "PT2H" }), step("three", { after: "P1D" })] };
const REMIND = { key: "remind", version: 1, name: "Reminder", purpose: "appointment_reminder", stopOn: ["replied"], steps: [step("day", { before: "P1D", anchor: "appointment.start" }), step("two-h", { before: "PT2H", anchor: "appointment.start" })] };
const OTHER = { key: "other", version: 1, name: "Other", purpose: "nurture", stopOn: ["replied", "lead_closed"], steps: [step("one", { after: "PT1H" })] };

function capture() {
  const sent: Notification[] = [];
  const adapter = defineMessaging({
    id: "capture", channels: ["sms", "email"], facet: FacetSchema.parse({ adapterId: "capture", kind: "messaging", title: "capture" }),
    async send(n): Promise<Delivery> { sent.push(n); return { status: "sent", providerMessageId: `pm_${sent.length}` }; },
  });
  const registry = AdapterRegistry.withBuiltins();
  registry.add(adapter);
  return { sent, registry };
}

async function bootWork(o: { engagement?: Record<string, unknown> | null; messaging?: Record<string, unknown> } = {}) {
  const cap = capture();
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } },
    messaging: {
      adapter: "capture", from: NUMBER, numbers: { [NUMBER]: T1 }, webhookSecret: "secret-0123456789abcdef", publicBaseUrl: "https://leads.test", unsubscribeSecret: "unsubscribe-secret-0123456789",
      templates: { "follow-up": "Following up, {{firstName}}.", ...Object.fromEntries(FIXTURE_TEMPLATES.map((k) => [k, "Hi {{firstName}}."])) },
      tenants: { [T1]: { business: "Acme HVAC", timezone: "America/Chicago" } },
      ...(o.messaging ?? {}),
    },
    ...(o.engagement === null ? {} : { engagement: { sequences: [SEQ, REMIND, OTHER], tenants: { [T1]: { defaultAssignee: "queue:front-desk" } }, ...(o.engagement ?? {}) } }),
  }, { requireConsent: false });
  const t = await boot(project, { db, nudge: false, registry: cap.registry });
  await db.tx(async (q) => {
    await q.query("INSERT INTO members (id, tenant_id, role, chat_identities) VALUES ($1,$2,'agent_ops',$3), ($4,$2,'agent_ops',$5)", [M1, T1, { telegram: "tg-1", name: "Dana" }, M2, { telegram: "tg-2" }]);
  });
  return { ...t, db, sent: cap.sent };
}
type T = Awaited<ReturnType<typeof bootWork>>;
const tick = async (t: T, n = 3) => { for (let i = 0; i < n; i++) await t.engine.pgRunner!.tick(); };
const at = async (t: T, ms: number) => { t.clock.t = NOW + ms; await tick(t); };
const intake = async (t: T, fields: Record<string, unknown> = {}) => {
  const r = await t.engine.ingest("site", post({ fields: lead(fields), ...consent }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body.leadId as string;
};
const events = async (t: T, id: string, type: string) => (await t.engine.leadTimeline(T1, id)).filter((e) => e.type === type);
const types = async (t: T, id: string) => (await t.engine.leadTimeline(T1, id)).map((e) => e.type);
const enroll = async (t: T, id: string, sequence: string, anchors?: Record<string, string>) => (await t.engine.enroll(id, { sequence, ...(anchors ? { anchors } : {}) })).body as { enrollmentId: string };
const state = async (t: T, id: string) => ((await t.engine.enrollments(id)).body.enrollments as { sequence: string; status: string; nextStep: number; stopReason?: string }[]);
const sms = (t: T, id: string, body: string, sid: string) => handleInboundSms(t.db, t.engine.messaging!, T1, { from: "+15125550142", to: NUMBER, body, messageId: sid });

describe("sequences", () => {
  it("send each step through the gate at its time, then complete", async () => {
    const t = await bootWork();
    const id = await intake(t);
    const { enrollmentId } = await enroll(t, id, "follow@1");
    await tick(t);
    expect(t.sent).toHaveLength(0); // the first step is an hour away
    await at(t, 30 * MIN);
    expect(t.sent).toHaveLength(0);
    await at(t, HOUR);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.text).toBe("Following up, Sam.");
    await at(t, 3 * HOUR); // the second step was due two hours after the first
    expect(t.sent).toHaveLength(2);
    await at(t, 3 * HOUR + 24 * HOUR);
    expect(t.sent).toHaveLength(3);
    expect(await state(t, id)).toEqual([expect.objectContaining({ sequence: "follow@1", status: "completed", nextStep: 3 })]);
    expect((await events(t, id, "sequence.step")).map((e) => (e.payload as { index: number }).index)).toEqual([0, 1, 2]);
    expect(await types(t, id)).toContain("sequence.completed");
    // Each step is one message: the step name carries the enrollment.
    expect((await t.engine.messages(id))!.map((m) => m.step)).toEqual(expect.arrayContaining([`seq:${enrollmentId}:0`, `seq:${enrollmentId}:2`]));
    await at(t, 40 * HOUR);
    expect(t.sent).toHaveLength(3); // nothing more, nothing twice
  });

  it("enrolling again returns the active enrollment; an unknown sequence and a missing anchor are refused", async () => {
    const t = await bootWork();
    const id = await intake(t);
    const a = await t.engine.enroll(id, { sequence: "follow@1" });
    const b = await t.engine.enroll(id, { sequence: "follow@1" });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.enrollmentId).toBe(a.body.enrollmentId);
    expect((await t.engine.enroll(id, { sequence: "nope@1" })).status).toBe(404);
    expect((await t.engine.enroll(id, { sequence: "remind@1" })).status).toBe(422);
    expect((await t.engine.enroll("33333333-3333-4333-8333-333333333333", { sequence: "follow@1" })).status).toBe(404);
  });

  it("a text from the person stops the sequence before its next step, and cancels a step already queued", async () => {
    const t = await bootWork();
    const id = await intake(t);
    await enroll(t, id, "follow@1");
    await at(t, HOUR);
    expect(t.sent).toHaveLength(1);
    await sms(t, id, "yes please call me", "SM1");
    expect(await state(t, id)).toEqual([expect.objectContaining({ status: "stopped", stopReason: "replied" })]);
    expect((await events(t, id, "sequence.stopped"))[0]!.payload).toMatchObject({ reason: "replied" });
    await at(t, 3 * HOUR);
    await at(t, 40 * HOUR);
    expect(t.sent).toHaveLength(1);
  });

  it("a reply cancels a step of the enrollment that is queued but not yet sent", async () => {
    const t = await bootWork();
    const id = await intake(t);
    const { enrollmentId } = await enroll(t, id, "follow@1");
    const step = `seq:${enrollmentId}:0`;
    expect((await t.engine.sendMessage(id, { step, channel: "sms", template: "follow-up" })).status).toBe("queued"); // queued, runner not run
    await sms(t, id, "call me instead", "SM2");
    expect((await t.engine.messages(id))!.find((m) => m.step === step)).toMatchObject({ status: "blocked", reason: "sequence_stopped" });
    await tick(t);
    expect(t.sent).toHaveLength(0);
  });

  it("STOP also stops them; booking stops only the sequences that stop on it", async () => {
    const t = await bootWork();
    const id = await intake(t);
    await enroll(t, id, "follow@1"); // stops on replied, booked
    await enroll(t, id, "other@1"); // stops on replied, lead_closed
    const r = await t.engine.completeLeadTasks(id, "booked");
    expect(r.body.stopped).toHaveLength(1);
    const s = await state(t, id);
    expect(s.find((x) => x.sequence === "follow@1")).toMatchObject({ status: "stopped", stopReason: "booked" });
    expect(s.find((x) => x.sequence === "other@1")).toMatchObject({ status: "active" });
    await sms(t, id, "STOP", "SM9");
    expect((await state(t, id)).every((x) => x.status === "stopped")).toBe(true);
    await at(t, 5 * HOUR);
    expect(t.sent).toHaveLength(0);
  });

  it("an operator can stop an enrollment whatever its stop list says", async () => {
    const t = await bootWork();
    const id = await intake(t);
    const { enrollmentId } = await enroll(t, id, "follow@1");
    expect((await t.engine.stopEnrollment(id, enrollmentId, "unsubscribed")).body.stopped).toEqual([enrollmentId]);
    expect((await t.engine.stopEnrollment(id, enrollmentId, "unsubscribed")).body.stopped).toEqual([]);
    expect((await t.engine.stopEnrollment(id, enrollmentId, "because")).status).toBe(422);
  });

  it("anchored reminders count back from the appointment and skip a step whose time has gone by", async () => {
    const t = await bootWork();
    const id = await intake(t);
    await enroll(t, id, "remind@1", { "appointment.start": new Date(NOW + 3 * HOUR).toISOString() });
    expect((await events(t, id, "sequence.step_skipped"))[0]!.payload).toMatchObject({ stepId: "day", why: "anchor_passed" });
    await tick(t);
    expect(t.sent).toHaveLength(0);
    await at(t, HOUR); // 2 h before the visit
    expect(t.sent).toHaveLength(1);
    expect(await state(t, id)).toEqual([expect.objectContaining({ status: "completed" })]);
  });

  it("a nurture route enrolls the lead in the same commit as the lead", async () => {
    const t = await bootWork({ engagement: { nurture: { route: "book_visit", sequence: "follow@1" } } });
    const id = await intake(t);
    expect(await state(t, id)).toEqual([expect.objectContaining({ sequence: "follow@1", status: "active" })]);
    expect(await types(t, id)).toContain("sequence.enrolled");
  });

  it("lgas fixtures load as they are; a sequence whose template or adapter channel is missing is refused at boot", async () => {
    const t = await bootWork({ engagement: { sequences: [], sequenceDir: seqDir, nurture: { route: "book_visit", sequence: "hvac-nurture@1" } } });
    expect([...t.engine.work!.sequences.keys()]).toEqual(expect.arrayContaining(["hvac-nurture@1", "hvac-appointment-reminder@1"]));
    await expect(bootWork({ engagement: { sequences: [{ ...SEQ, steps: [{ ...step("one", { after: "PT1H" }), template: "ghost" }] }] } })).rejects.toThrow(/template "ghost"/);
    await expect(bootWork({ engagement: { nurture: { route: "x", sequence: "nope@1" } } })).rejects.toThrow(/unknown sequence "nope@1"/);
    await expect(bootWork({ engagement: { sequences: [SEQ, SEQ] } })).rejects.toThrow(/defined twice/);
  });
});

describe("rep tasks and the SLA ladder", () => {
  const rep = { engagement: { repTasks: { book_visit: { kind: "call" } } } };
  it("a routed lead opens a task due at its tier's SLA, assigned to the tenant's default", async () => {
    const t = await bootWork(rep);
    const id = await intake(t);
    const tasks = (await t.engine.tasks(T1, { leadId: id })).body.tasks as { id: string; kind: string; status: string; assignee: string; dueAt: string; priority: string }[];
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ kind: "call", status: "open", assignee: "queue:front-desk", priority: "urgent", dueAt: new Date(NOW + 5 * MIN).toISOString() }); // hot: 5 minutes
    expect(await types(t, id)).toContain("task.created");
  });

  it("an open task escalates once at its due time, then moves to the fallback after the grace period, once", async () => {
    const t = await bootWork({ engagement: { ...rep.engagement, sla: { fallbackAssignee: "queue:manual" } } });
    const id = await intake(t);
    await at(t, 4 * MIN);
    expect(await events(t, id, "sla.breached")).toHaveLength(0);
    await at(t, 5 * MIN);
    expect(await events(t, id, "sla.breached")).toHaveLength(1);
    expect((await events(t, id, "sla.breached"))[0]!.payload).toMatchObject({ kind: "call", tier: "hot", assignee: "queue:front-desk" });
    expect(((await t.engine.escalations(T1, true)).body.escalations as unknown[])).toHaveLength(1);
    await at(t, 14 * MIN); // grace for hot is 10 minutes after the breach
    expect(await events(t, id, "task.reassigned")).toHaveLength(0);
    await at(t, 16 * MIN);
    const moved = await events(t, id, "task.reassigned");
    expect(moved).toHaveLength(1);
    expect(moved[0]!.payload).toMatchObject({ from: "queue:front-desk", to: "queue:manual", reason: "sla_grace" });
    await at(t, 3 * HOUR);
    expect(await events(t, id, "sla.breached")).toHaveLength(1);
    expect(await events(t, id, "task.reassigned")).toHaveLength(1);
    const task = ((await t.engine.tasks(T1, { leadId: id })).body.tasks as { assignee: string; escalation: { reassignedTo: string } }[])[0]!;
    expect(task).toMatchObject({ assignee: "queue:manual", escalation: { reassignedTo: "queue:manual" } });
  });

  it("a task completed in time never escalates; one completed during the grace period is never reassigned", async () => {
    const t = await bootWork(rep);
    const a = await intake(t);
    const taskA = ((await t.engine.tasks(T1, { leadId: a })).body.tasks as { id: string }[])[0]!.id;
    expect((await t.engine.completeTask(taskA)).body).toMatchObject({ changed: true });
    expect((await t.engine.completeTask(taskA)).body).toMatchObject({ changed: false });
    await at(t, 10 * MIN);
    expect(await events(t, a, "sla.breached")).toHaveLength(0);

    const b = await intake(t, { phone: "(512) 555-0199" });
    t.clock.t = NOW + 10 * MIN; // lead b arrived "now"; its due time is 5 minutes on
    const taskB = ((await t.engine.tasks(T1, { leadId: b })).body.tasks as { id: string; dueAt: string }[])[0]!;
    t.clock.t = Date.parse(taskB.dueAt);
    await tick(t);
    expect(await events(t, b, "sla.breached")).toHaveLength(1);
    await t.engine.completeTask(taskB.id);
    t.clock.t += HOUR;
    await tick(t);
    expect(await events(t, b, "task.reassigned")).toHaveLength(0);
    expect((await t.engine.completeTask("33333333-3333-4333-8333-333333333333")).status).toBe(404);
  });

  it("completing a lead's tasks leaves a hand-off's task alone and is a no-op the second time", async () => {
    const t = await bootWork(rep);
    const id = await intake(t);
    await t.engine.openHandoff(id, { reason: "complaint" });
    const r = await t.engine.completeLeadTasks(id, "booked");
    expect((r.body.completed as string[]).length).toBe(1); // the call task, not the hand-off
    expect((await t.engine.completeLeadTasks(id, "booked")).body.completed).toEqual([]);
    expect((await t.engine.leadHandoff(id)).body).toMatchObject({ status: "open" });
    expect((await t.engine.completeLeadTasks(id, "maybe")).status).toBe(422);
  });

  it("is invisible to another tenant (row-level security)", async () => {
    const t = await bootWork(rep);
    await intake(t);
    await t.db.tx((q) => q.query("INSERT INTO tenants (id, name) VALUES ($1::uuid, $1::text) ON CONFLICT DO NOTHING", [T2]));
    expect((await t.engine.tasks(T2, {})).body.tasks).toEqual([]);
    expect(((await t.engine.tasks(T1, {})).body.tasks as unknown[]).length).toBe(1);
  });
});

describe("hand-offs", () => {
  it("open one hand-off per lead; the agent stays out while a person has the conversation", async () => {
    const t = await bootWork();
    const id = await intake(t);
    expect(await t.engine.conversationOwner(id)).toBe("agent");
    const a = await t.engine.openHandoff(id, { reason: "price_question", note: "wants a number" });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ status: "open", reason: "price_question", note: "wants a number", assignedTo: null, takenBy: null });
    const b = await t.engine.openHandoff(id, { reason: "complaint" });
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(await events(t, id, "handoff.opened")).toHaveLength(1);
    expect(JSON.stringify(await t.engine.leadTimeline(T1, id))).not.toContain("wants a number"); // the note is data: not in events
    expect(await t.engine.conversationOwner(id)).toBe("person");
    // An agent reply is refused with nothing stored; a person's reply still goes through the gate.
    const agent = await t.engine.sendMessage(id, { step: "reply:1", channel: "sms", template: "follow-up", author: "agent" });
    expect(agent).toMatchObject({ status: "conflict" });
    expect((agent as { message: string }).message).toMatch(/handed_off/);
    expect((await t.engine.messages(id))!.some((m) => m.step === "reply:1")).toBe(false);
    const person = await t.engine.sendMessage(id, { step: "reply:2", channel: "sms", template: "follow-up", author: "member" });
    expect(person.status).toBe("queued");
    // The text from the person says who owns the conversation.
    await sms(t, id, "what does it cost?", "SM5");
    expect((await events(t, id, "sms.received"))[0]!.payload).toMatchObject({ owner: "person" });
    expect((await t.engine.openHandoff(id, { reason: "nonsense" })).status).toBe(422);
    expect((await t.engine.openHandoff("33333333-3333-4333-8333-333333333333", { reason: "other" })).status).toBe(404);
  });

  it("an agent reply written before the hand-off is blocked when it is claimed", async () => {
    const t = await bootWork();
    const id = await intake(t);
    await tick(t);
    const q = await t.engine.sendMessage(id, { step: "reply:1", channel: "sms", template: "follow-up", author: "agent" });
    expect(q.status).toBe("queued");
    await t.engine.openHandoff(id, { reason: "asked_for_person" });
    await tick(t);
    expect(t.sent).toHaveLength(0);
    expect((await t.engine.messages(id))!.find((m) => m.step === "reply:1")).toMatchObject({ status: "blocked", reason: "handed_off" });
    // Released: the agent owns the conversation again, and a blocked step is put back by asking again.
    const h = await t.engine.leadHandoff(id);
    await t.engine.changeHandoff(h.body.id as string, "release", { kind: "member", userId: M1 });
    expect((await t.engine.sendMessage(id, { step: "reply:1", channel: "sms", template: "follow-up", author: "agent" })).status).toBe("queued");
    await tick(t);
    expect(t.sent).toHaveLength(1);
  });

  it("take, hand to on-call, take back, release; each is idempotent and refuses the wrong member", async () => {
    const t = await bootWork();
    const id = await intake(t);
    const h = (await t.engine.openHandoff(id, { reason: "no_booking" })).body.id as string;
    const take = (m: string) => t.engine.changeHandoff(h, "take", { kind: "member", userId: m });
    const r1 = await take(M1);
    expect(r1.body).toMatchObject({ status: "taken", assignedTo: "member", takenBy: { userId: M1, name: "Dana" } });
    expect((await take(M1)).status).toBe(200);
    const other = await take(M2);
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: "already_taken", details: { takenBy: { userId: M1 } } });
    const task = () => ((t.engine.tasks(T1, { leadId: id })) as Promise<{ body: { tasks: { assignee: string; status: string }[] } }>).then((r) => r.body.tasks[0]!);
    expect(await task()).toMatchObject({ assignee: M1 });
    const oc = await t.engine.changeHandoff(h, "oncall", { kind: "chat", platform: "telegram", id: "tg-2" }); // a chat relay names the member
    expect(oc.body).toMatchObject({ status: "taken", assignedTo: "on_call", takenBy: null });
    expect(await task()).toMatchObject({ assignee: "queue:on-call" });
    expect((await t.engine.changeHandoff(h, "oncall", { kind: "member", userId: M1 })).status).toBe(200);
    expect((await take(M2)).body).toMatchObject({ assignedTo: "member", takenBy: { userId: M2 } }); // a member can take what on-call holds
    expect((await t.engine.changeHandoff(h, "take", { kind: "member", userId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" })).status).toBe(403);
    expect((await t.engine.changeHandoff(h, "take", { kind: "bot" })).status).toBe(422);
    const rel = await t.engine.changeHandoff(h, "release", { kind: "member", userId: M2 });
    expect(rel.body).toMatchObject({ status: "released" });
    expect(rel.body.releasedAt).toBeTruthy();
    expect((await t.engine.changeHandoff(h, "release", { kind: "member", userId: M1 })).status).toBe(200);
    expect((await take(M1)).status).toBe(409);
    expect((await task()).status).toBe("done");
    expect(await t.engine.conversationOwner(id)).toBe("agent");
    expect(await types(t, id)).toEqual(expect.arrayContaining(["handoff.opened", "handoff.taken", "handoff.assigned", "handoff.released"]));
    expect((await t.engine.openHandoff(id, { reason: "other" })).status).toBe(201); // a released lead can be handed off again
    expect(((await t.engine.handoffs(T1, ["released"])).body.handoffs as unknown[]).length).toBe(1);
    expect(((await t.engine.handoffs(T1)).body.handoffs as unknown[]).length).toBe(1);
  });

  it("a hand-off nobody takes climbs the SLA ladder; one a person took does not", async () => {
    const t = await bootWork();
    const a = await intake(t);
    const b = await intake(t, { phone: "(512) 555-0188" });
    await t.engine.openHandoff(a, { reason: "complaint" });
    const hb = (await t.engine.openHandoff(b, { reason: "complaint" })).body.id as string;
    await t.engine.changeHandoff(hb, "take", { kind: "member", userId: M1 });
    await at(t, 6 * MIN);
    expect(await events(t, a, "sla.breached")).toHaveLength(1);
    expect(await events(t, b, "sla.breached")).toHaveLength(0);
    await at(t, 3 * HOUR);
    expect(await events(t, b, "task.reassigned")).toHaveLength(0);
    expect(await events(t, a, "task.reassigned")).toHaveLength(1);
  });

  it("serves the work routes over HTTP behind the admin key", async () => {
    const t = await bootWork({ engagement: { repTasks: { book_visit: { kind: "call" } } } });
    const id = await intake(t);
    const server = createHttpServer(t.engine);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const admin = { authorization: "Bearer admin-key-0123456789abc", "content-type": "application/json" };
      expect((await fetch(`${base}/v1/handoffs`)).status).toBe(401);
      const open = await fetch(`${base}/v1/leads/${id}/handoffs`, { method: "POST", headers: admin, body: JSON.stringify({ reason: "complaint" }) });
      expect(open.status).toBe(201);
      const h = (await open.json()) as { id: string };
      expect((await fetch(`${base}/v1/leads/${id}/handoff`, { headers: admin })).status).toBe(200);
      const took = await fetch(`${base}/v1/handoffs/${h.id}/take`, { method: "POST", headers: admin, body: JSON.stringify({ actor: { kind: "member", userId: M1 } }) });
      expect(took.status).toBe(200);
      expect(await took.json()).toMatchObject({ status: "taken" });
      expect((await (await fetch(`${base}/v1/handoffs`, { headers: admin })).json() as { handoffs: unknown[] }).handoffs).toHaveLength(1);
      expect((await (await fetch(`${base}/v1/tasks?status=open`, { headers: admin })).json() as { tasks: unknown[] }).tasks).toHaveLength(2);
      expect((await fetch(`${base}/v1/escalations?open=1`, { headers: admin })).status).toBe(200);
      const en = await fetch(`${base}/v1/leads/${id}/enrollments`, { method: "POST", headers: admin, body: JSON.stringify({ sequence: "follow@1" }) });
      expect(en.status).toBe(201);
      expect((await (await fetch(`${base}/v1/leads/${id}/enrollments`, { headers: admin })).json() as { enrollments: unknown[] }).enrollments).toHaveLength(1);
      const done = await fetch(`${base}/v1/leads/${id}/tasks/complete`, { method: "POST", headers: admin, body: JSON.stringify({ reason: "booked" }) });
      expect(await done.json()).toMatchObject({ completed: expect.any(Array), stopped: expect.any(Array) });
      expect((await fetch(`${base}/v1/handoffs/33333333-3333-4333-8333-333333333333/release`, { method: "POST", headers: admin, body: JSON.stringify({ actor: { kind: "member", userId: M1 } }) })).status).toBe(404);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("doctor reports the work in flight; without `engagement` the routes are not there", async () => {
    const t = await bootWork({ engagement: { repTasks: { book_visit: { kind: "call" } } } });
    await intake(t);
    const c = (await t.engine.doctor()).checks.filter((x) => x.scope === "engagement");
    expect(c.find((x) => x.probe === "work")).toMatchObject({ green: true });
    expect(c.find((x) => x.probe === "work")!.detail).toMatch(/3 sequence\(s\); 1 open task/);
    const bare = await bootWork({ engagement: null });
    expect(bare.engine.work).toBeUndefined();
    const server = createHttpServer(bare.engine);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/handoffs`, { headers: { authorization: "Bearer admin-key-0123456789abc" } });
      expect(r.status).toBe(404);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
