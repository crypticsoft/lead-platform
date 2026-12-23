import { afterEach, describe, expect, it } from "vitest";
import { FacetSchema, eventIdFor, type CalendarAdapter, type CalendarEvent, type CalendarResult, type ChangesResult, type ExternalEvent } from "@lead-platform/contracts";
import { defineCalendar } from "@lead-platform/adapters";
import { AdapterRegistry, createHttpServer } from "../src/index.js";
import { boot, closeDbs, consent, freshDb, lead, post, writeProject, NOW } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const HOUR = 3_600_000;
const SEQ = { key: "follow", version: 1, name: "Follow up", purpose: "nurture", stopOn: ["replied", "booked"], steps: [{ id: "one", wait: { after: "PT1H" }, channel: "sms", template: "follow-up" }] };
const hours = { mon: ["08:00-12:00"], tue: ["08:00-12:00"], wed: ["08:00-12:00"], thu: ["08:00-12:00"], fri: ["08:00-12:00"] };
const CAL = { tenant: T1, timezone: "America/Phoenix", hours, slotStepMinutes: 60, durationMinutes: 60, bufferAfterMinutes: 30, minNoticeMinutes: 60, horizonDays: 14, services: { install: {}, repair: { durationMinutes: 120 }, storm: { mode: "emergency_dispatch" }, weekend_only: { weekdays: [5] } } };

/** A fake outside calendar: records what the engine pushes, and serves scripted changes. */
function fakeCalendar() {
  const upserts: CalendarEvent[] = [];
  const deletes: string[] = [];
  const state = { changes: [] as ExternalEvent[], token: 0, fail: false, expire: false, lists: [] as (string | null)[] };
  const adapter = defineCalendar({
    id: "fake-cal", facet: FacetSchema.parse({ adapterId: "fake-cal", kind: "calendar", title: "fake" }),
    async upsertEvent(_x: string, ev: CalendarEvent): Promise<CalendarResult> { if (state.fail) return { ok: false, retryable: true, error: "boom" }; upserts.push(ev); return { ok: true }; },
    async deleteEvent(_x: string, id: string): Promise<CalendarResult> { if (state.fail) return { ok: false, retryable: true, error: "boom" }; deletes.push(id); return { ok: true }; },
    async listChanges(_x: string, token: string | null): Promise<ChangesResult> {
      state.lists.push(token);
      if (state.expire && token) { state.expire = false; return { ok: false, retryable: false, expired: true, error: "expired" }; }
      const events = state.changes; state.changes = [];
      return { ok: true, events, nextToken: `t${++state.token}` };
    },
  } as CalendarAdapter<unknown>);
  const registry = AdapterRegistry.withBuiltins();
  registry.add(adapter);
  return { upserts, deletes, state, registry };
}

async function bootBooking(o: { calendars?: Record<string, unknown>; external?: boolean; engagement?: boolean; booking?: Record<string, unknown> } = {}) {
  const cal = fakeCalendar();
  const db = await freshDb();
  const project = writeProject({
    database: { url: "pglite://memory" },
    sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } },
    messaging: { adapter: "mock", from: "+16235550100", numbers: { "+16235550100": T1 }, webhookSecret: "secret-0123456789abcdef", publicBaseUrl: "https://leads.test", unsubscribeSecret: "unsubscribe-secret-0123456789", templates: { "follow-up": "Hi {{firstName}}." }, tenants: { [T1]: { business: "Acme", timezone: "America/Phoenix" } } },
    ...(o.engagement === false ? {} : { engagement: { sequences: [SEQ], tenants: { [T1]: { defaultAssignee: "queue:front-desk" } }, repTasks: { book_visit: { kind: "call" } } } }),
    booking: { ...(o.external ? { adapter: "fake-cal", syncMinutes: 0 } : {}), calendars: o.calendars ?? { main: { ...CAL, ...(o.external ? { externalId: "ext-main" } : {}) } }, ...(o.booking ?? {}) },
  }, { requireConsent: false });
  const t = await boot(project, { db, nudge: false, registry: cal.registry });
  return { ...t, db, cal };
}
type T = Awaited<ReturnType<typeof bootBooking>>;
const intake = async (t: T, fields: Record<string, unknown> = {}) => {
  const r = await t.engine.ingest("site", post({ fields: lead({ phone: `(512) 555-${String(1000 + Math.floor(Math.random() * 8999))}`, ...fields }), ...consent }));
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body.leadId as string;
};
interface Slot { start: string; end: string; label: string }
const slots = async (t: T, id: string, q: Record<string, unknown> = {}) => (await t.engine.slots(id, q as never));
const firstSlots = async (t: T, id: string, limit = 5) => ((await slots(t, id, { limit })).body.slots as Slot[]);
const book = (t: T, id: string, start: string, extra: Record<string, unknown> = {}) => t.engine.bookLead(id, { start, ...extra });
const types = async (t: T, id: string) => (await t.engine.leadTimeline(T1, id)).map((e) => e.type);

describe("slots", () => {
  it("offers the next open starts in the calendar's own zone", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    const r = await slots(t, id);
    expect(r.status).toBe(200);
    // "now" is Wed 12:33 in Phoenix: past closing, so the first slot is Thursday 8:00.
    expect(r.body).toMatchObject({ calendarId: "main", service: "install", timezone: "America/Phoenix", durationMinutes: 60 });
    const s = r.body.slots as Slot[];
    expect(s).toHaveLength(3);
    expect(s[0]).toEqual({ start: "2025-12-18T08:00:00-07:00", end: "2025-12-18T09:00:00-07:00", label: "Thu Dec 18, 8:00 AM" });
    expect(s.map((x) => x.label)).toEqual(["Thu Dec 18, 8:00 AM", "Thu Dec 18, 9:00 AM", "Thu Dec 18, 10:00 AM"]);
    expect((await firstSlots(t, id, 20))).toHaveLength(20);
  });

  it("uses the service's duration, refuses a service an agent does not book, and asks for what is missing", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    expect((await slots(t, id, { service: "repair" })).body.durationMinutes).toBe(120);
    expect((await slots(t, id, { service: "repair", limit: 10 })).body.slots as Slot[]).toSatisfy((s: Slot[]) => s.every((x) => Date.parse(x.end) - Date.parse(x.start) === 2 * HOUR));
    const storm = await slots(t, id, { service: "storm" });
    expect(storm).toMatchObject({ status: 409, body: { code: "not_bookable", details: { reason: "emergency_dispatch" } } });
    expect((await slots(t, id, { service: "weekend_only" })).body.slots).toEqual([]); // the calendar has no weekend hours
    const none = await intake(t);
    await t.db.tx((q) => q.query("UPDATE leads SET fields = fields - 'service' WHERE id = $1", [none]));
    expect((await slots(t, none)).status).toBe(422);
    expect((await slots(t, id, { service: "Bad Key" })).status).toBe(422);
    expect((await slots(t, id, { calendarId: "other" })).status).toBe(404);
    expect((await slots(t, id, { limit: 99 })).status).toBe(422);
    expect((await slots(t, "33333333-3333-4333-8333-333333333333")).status).toBe(404);
  });

  it("needs a calendarId when the tenant has more than one active calendar", async () => {
    const t = await bootBooking({ calendars: { main: CAL, second: CAL } });
    const id = await intake(t);
    expect(await slots(t, id)).toMatchObject({ status: 422, body: { code: "calendar_required" } });
    expect((await slots(t, id, { calendarId: "second" })).status).toBe(200);
    const inactive = await bootBooking({ calendars: { main: { ...CAL, active: false } } });
    expect(await slots(inactive, await intake(inactive))).toMatchObject({ status: 422, body: { code: "calendar_required" } });
    const named = await bootBooking({ calendars: { main: CAL, closed: { ...CAL, active: false } } });
    expect((await slots(named, await intake(named), { calendarId: "closed" })).body.code).toBe("calendar_inactive");
  });
});

describe("booking", () => {
  it("books an offered slot, and the slot (and the one its buffer covers) is gone", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    const [first] = await firstSlots(t, id);
    const r = await book(t, id, first!.start, { notes: "gate code 1234" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ leadId: id, calendarId: "main", service: "install", start: first!.start, end: first!.end, status: "booked", sync: null });
    expect(JSON.stringify((await t.engine.bookings(id)).body)).not.toContain("gate code");
    const after = (await firstSlots(t, id, 3)).map((s) => s.label);
    // 8:00-9:00 is booked, its 30 minute buffer runs to 9:30, so 9:00 is gone and 10:00 is next.
    expect(after).toEqual(["Thu Dec 18, 10:00 AM", "Thu Dec 18, 11:00 AM", "Fri Dec 19, 8:00 AM"]);
    const created = (await t.engine.leadTimeline(T1, id)).find((e) => e.type === "booking.created")!;
    expect(created.payload).toMatchObject({ bookingId: (r.body as { id: string }).id, notes: "gate code 1234", start: first!.start });
  });

  it("refuses a start that is not an offered slot, and a wrong end", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    for (const start of ["2025-12-18T08:15:00-07:00", "2025-12-18T13:00:00-07:00", "2025-12-20T08:00:00-07:00", "2025-12-18T07:00:00-07:00"]) {
      expect((await book(t, id, start)).body, start).toMatchObject({ code: "slot_unavailable" });
    }
    expect((await book(t, id, "2025-12-18T08:00:00-07:00", { end: "2025-12-18T10:00:00-07:00" })).body.code).toBe("validation_failed");
    expect((await book(t, id, "2025-12-18T08:00:00")).body.code).toBe("validation_failed"); // no offset
    expect((await book(t, id, "tomorrow")).status).toBe(422);
    expect((await book(t, id, "2025-12-18T08:00:00-07:00", { end: "2025-12-18T09:00:00-07:00" })).status).toBe(201);
    expect((await t.engine.bookLead(id, {})).status).toBe(422);
    expect((await book(t, id, "2025-12-18T10:00:00-07:00", { service: "storm" })).body).toMatchObject({ code: "not_bookable" });
  });

  it("gives the second booking of a slot 409, and a retry of the same booking the same booking", async () => {
    const t = await bootBooking();
    const a = await intake(t);
    const b = await intake(t);
    const [s] = await firstSlots(t, a);
    const one = await book(t, a, s!.start);
    expect(one.status).toBe(201);
    expect(await book(t, b, s!.start)).toMatchObject({ status: 409, body: { code: "slot_taken" } });
    const again = await book(t, a, s!.start);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(one.body.id);
    expect((await t.engine.bookings(a)).body.bookings).toHaveLength(1);
    // A start inside the first one's buffer is taken too.
    expect((await book(t, b, "2025-12-18T09:00:00-07:00")).body.code).toBe("slot_taken");
  });

  it("lets only one of two concurrent bookings of a slot win", async () => {
    const t = await bootBooking();
    const ids = [await intake(t), await intake(t), await intake(t)];
    const [s] = await firstSlots(t, ids[0]!);
    const rs = await Promise.all(ids.map((id) => book(t, id, s!.start)));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  it("stops the lead's sequences and completes its rep tasks, but not a hand-off", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    await t.engine.enroll(id, { sequence: "follow@1" });
    const handoff = await t.engine.openHandoff(id, { reason: "complaint" });
    expect(handoff.status).toBe(201);
    const openBefore = ((await t.engine.tasks(T1, { status: "open" })).body.tasks as { kind: string }[]).map((x) => x.kind).sort();
    expect(openBefore).toContain("handoff");
    const [s] = await firstSlots(t, id);
    expect((await book(t, id, s!.start)).status).toBe(201);
    expect(((await t.engine.enrollments(id)).body.enrollments as { status: string; stopReason?: string }[])[0]).toMatchObject({ status: "stopped", stopReason: "booked" });
    const open = ((await t.engine.tasks(T1, { status: "open" })).body.tasks as { kind: string }[]).map((x) => x.kind);
    expect(open).toEqual(["handoff"]);
  });

  it("works without engagement configured", async () => {
    const t = await bootBooking({ engagement: false });
    const id = await intake(t);
    const [s] = await firstSlots(t, id);
    expect((await book(t, id, s!.start)).status).toBe(201);
  });
});

describe("cancel and reschedule", () => {
  it("frees the slot on cancel, and a repeat changes nothing", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    const [s] = await firstSlots(t, id);
    const b = (await book(t, id, s!.start)).body as { id: string };
    const c = await t.engine.cancelBooking(b.id, "changed my mind");
    expect(c).toMatchObject({ status: 200, body: { status: "cancelled", cancelReason: "changed my mind", changed: true } });
    expect((await t.engine.cancelBooking(b.id, "again")).body).toMatchObject({ changed: false, cancelReason: "changed my mind" });
    expect((await firstSlots(t, id, 1))[0]).toEqual(s);
    expect((await t.engine.cancelBooking("33333333-3333-4333-8333-333333333333", "x")).status).toBe(404);
    expect((await types(t, id)).filter((x) => x === "booking.cancelled")).toHaveLength(1);
    expect((await book(t, id, s!.start)).status).toBe(201); // the lead can book it again
  });

  it("moves a booking: the old row is rescheduled, the new one booked, one event, and the old time is free", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    const [a, , b] = await firstSlots(t, id);
    const first = (await book(t, id, a!.start)).body as { id: string };
    const moved = await t.engine.rescheduleBooking(first.id, { start: b!.start });
    expect(moved.status).toBe(201);
    expect(moved.body).toMatchObject({ status: "booked", start: b!.start, rescheduledFrom: first.id });
    const all = (await t.engine.bookings(id)).body.bookings as { id: string; status: string; rescheduledTo: string | null }[];
    expect(all.find((x) => x.id === first.id)).toMatchObject({ status: "rescheduled", rescheduledTo: moved.body.id });
    expect((await types(t, id)).filter((x) => x === "booking.rescheduled")).toHaveLength(1);
    expect((await types(t, id)).filter((x) => x === "booking.created")).toHaveLength(1);
    expect(await firstSlots(t, id, 1)).toEqual([a]);
    expect((await t.engine.cancelBooking(first.id, "x")).status).toBe(409); // cancel the new one
    expect((await t.engine.rescheduleBooking(first.id, { start: a!.start })).status).toBe(409);
  });

  it("may move onto time its own buffer covers, and keeps the original when the target is taken", async () => {
    const t = await bootBooking();
    const a = await intake(t);
    const b = await intake(t);
    const [s1, s2, s3, s4] = await firstSlots(t, a);
    const mine = (await book(t, a, s1!.start)).body as { id: string };
    await book(t, b, s4!.start);
    const clash = await t.engine.rescheduleBooking(mine.id, { start: s3!.start }); // 10:00 runs its buffer into 11:00
    expect(clash).toMatchObject({ status: 409, body: { code: "slot_taken" } });
    expect(((await t.engine.bookings(a)).body.bookings as { status: string }[]).map((x) => x.status)).toEqual(["booked"]);
    expect((await t.engine.rescheduleBooking(mine.id, { start: s2!.start })).status).toBe(201); // 9:00 sits in its own 8:00 buffer
    expect((await t.engine.rescheduleBooking(mine.id, { start: "2025-12-18T08:15:00-07:00" })).status).toBe(409); // already moved
  });
});

describe("the outside calendar", () => {
  it("pushes an event that names the service only, and deletes it on cancel", async () => {
    const t = await bootBooking({ external: true });
    const id = await intake(t);
    const [s] = await firstSlots(t, id);
    const b = (await book(t, id, s!.start, { notes: "secret note" })).body as { id: string; sync: string };
    expect(b.sync).toBe("pending");
    await t.engine.syncBooking("main");
    expect(t.cal.upserts).toHaveLength(1);
    expect(t.cal.upserts[0]).toMatchObject({ eventId: eventIdFor(b.id), bookingId: b.id, summary: "install (booked)", start: new Date(s!.start).toISOString() });
    expect(JSON.stringify(t.cal.upserts)).not.toMatch(/secret note|Sam|555/);
    expect(((await t.engine.bookings(id)).body.bookings as { sync: string }[])[0]!.sync).toBe("synced");
    await t.engine.syncBooking("main");
    expect(t.cal.upserts).toHaveLength(1); // nothing pending: nothing pushed twice
    await t.engine.cancelBooking(b.id, "no");
    await t.engine.syncBooking("main");
    expect(t.cal.deletes).toEqual([eventIdFor(b.id)]);
  });

  it("records a provider failure and retries it at the next sync", async () => {
    const t = await bootBooking({ external: true });
    const id = await intake(t);
    const [s] = await firstSlots(t, id);
    await book(t, id, s!.start);
    t.cal.state.fail = true;
    expect((await t.engine.syncBooking("main")).body).toMatchObject({ failed: 1, pushed: 0 });
    expect(((await t.engine.bookings(id)).body.bookings as { sync: string }[])[0]!.sync).toBe("failed");
    t.cal.state.fail = false;
    expect((await t.engine.syncBooking("main")).body).toMatchObject({ failed: 0, pushed: 1 });
    expect(((await t.engine.bookings(id)).body.bookings as { sync: string }[])[0]!.sync).toBe("synced");
  });

  it("turns busy time pulled from the outside into taken slots, and removes it when it goes", async () => {
    const t = await bootBooking({ external: true });
    const id = await intake(t);
    const [s0] = await firstSlots(t, id);
    expect(s0!.label).toBe("Thu Dec 18, 8:00 AM");
    const busy: ExternalEvent = { id: "evt1", etag: "e1", status: "confirmed", start: "2025-12-18T08:00:00-07:00", end: "2025-12-18T09:30:00-07:00" };
    t.cal.state.changes = [busy];
    expect((await t.engine.syncBooking("main")).body).toMatchObject({ busyUpserted: 1, fullResync: true });
    expect((await firstSlots(t, id, 1))[0]!.label).toBe("Thu Dec 18, 10:00 AM");
    expect((await book(t, id, s0!.start)).body.code).toBe("slot_taken");
    // Free time ("show as free") is not busy; a deleted event frees the slots.
    t.cal.state.changes = [{ id: "evt2", status: "confirmed", start: "2025-12-18T10:00:00-07:00", end: "2025-12-18T11:00:00-07:00", transparent: true }, { id: "evt1", status: "cancelled" }];
    expect((await t.engine.syncBooking("main")).body).toMatchObject({ busyRemoved: 1, fullResync: false });
    expect((await firstSlots(t, id, 1))[0]).toEqual(s0);
    expect(t.cal.state.lists).toEqual([null, "t1"]);
  });

  it("reads an all-day event as busy for the whole local day, and starts over when the token expires", async () => {
    const t = await bootBooking({ external: true });
    const id = await intake(t);
    t.cal.state.changes = [{ id: "day", status: "confirmed", startDate: "2025-12-18", endDate: "2025-12-19" }];
    await t.engine.syncBooking("main");
    expect((await firstSlots(t, id, 1))[0]!.label).toBe("Fri Dec 19, 8:00 AM");
    t.cal.state.expire = true;
    t.cal.state.changes = [];
    const r = await t.engine.syncBooking("main");
    expect(r.body).toMatchObject({ fullResync: true, busyRemoved: 1 }); // a full listing without it: it is gone
    expect((await firstSlots(t, id, 1))[0]!.label).toBe("Thu Dec 18, 8:00 AM");
  });

  it("cancels a booking whose event was deleted on the outside, and ignores events of its own", async () => {
    const t = await bootBooking({ external: true });
    const id = await intake(t);
    const [s] = await firstSlots(t, id);
    const b = (await book(t, id, s!.start)).body as { id: string };
    await t.engine.syncBooking("main");
    t.cal.state.changes = [{ id: eventIdFor(b.id), status: "confirmed", start: s!.start, end: s!.end, bookingId: b.id }];
    await t.engine.syncBooking("main");
    expect(((await t.engine.bookings(id)).body.bookings as { status: string }[])[0]!.status).toBe("booked");
    t.cal.state.changes = [{ id: eventIdFor(b.id), status: "cancelled", bookingId: b.id }];
    expect((await t.engine.syncBooking("main")).body).toMatchObject({ cancelledByProvider: 1 });
    expect(((await t.engine.bookings(id)).body.bookings as { status: string; cancelReason: string }[])[0]).toMatchObject({ status: "cancelled", cancelReason: "external" });
    expect(t.cal.deletes).toEqual([]); // the delete the booking's cancel would queue is already done
  });

  it("answers not_linked for a calendar without an outside calendar, and 404 for an unknown one", async () => {
    const t = await bootBooking();
    expect((await t.engine.syncBooking("main")).body.code).toBe("not_linked");
    expect((await t.engine.syncBooking("nope")).status).toBe(404);
  });

  it("shows the calendars in doctor, red while a booking cannot be pushed", async () => {
    const t = await bootBooking({ external: true });
    const id = await intake(t);
    const [s] = await firstSlots(t, id);
    await book(t, id, s!.start);
    const probe = async () => (await t.engine.doctor()).checks.find((c) => c.scope === "booking")!;
    expect(await probe()).toMatchObject({ green: true, detail: expect.stringMatching(/1 calendar\(s\), 1 upcoming booking\(s\), outside calendar fake-cal: 0/) });
    t.cal.state.fail = true;
    await t.engine.syncBooking("main");
    expect((await probe()).green).toBe(false);
  });
});

describe("the Google Calendar example plugin", () => {
  const path = new URL("./fixtures/plugins-cal/google-calendar.mjs", import.meta.url);
  it("is the shipped example, meets the contract, and refuses a bad key", async () => {
    const fs = await import("node:fs");
    expect(fs.readFileSync(path, "utf8")).toBe(fs.readFileSync(new URL("../../examples/plugins/google-calendar.example.mjs", import.meta.url), "utf8"));
    const registry = AdapterRegistry.withBuiltins();
    await registry.loadDir(new URL("./fixtures/plugins-cal", import.meta.url).pathname);
    const a = registry.calendarAdapter("google-calendar")!;
    expect(a).toBeDefined();
    expect(a.validate!({ serviceAccount: "{}" })[0]).toMatch(/client_email/);
    expect(a.validate!({ serviceAccount: "/nope/key.json" })[0]).toMatch(/serviceAccount/);
  });

  it("creates, overwrites and deletes events, lists changes and reports an expired token", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const cfg = { serviceAccount: JSON.stringify({ client_email: "sa@example.iam", private_key: privateKey }) };
    const registry = AdapterRegistry.withBuiltins();
    await registry.loadDir(new URL("./fixtures/plugins-cal", import.meta.url).pathname);
    const a = registry.calendarAdapter("google-calendar")!;
    const calls: { method: string; url: string; body: string }[] = [];
    let script: (c: { method: string; url: string }) => { status: number; body?: unknown } = () => ({ status: 200 });
    const fetch = async (url: string, init: { method: string; body: string }) => {
      calls.push({ method: init.method, url, body: init.body });
      const r = url.includes("oauth2") ? { status: 200, body: { access_token: "tok", expires_in: 3600 } } : script({ method: init.method, url });
      return { status: r.status, headers: { get: () => null }, text: async () => JSON.stringify(r.body ?? {}) };
    };
    const ctx = { idempotencyKey: "k", fetch, now: () => NOW };
    const ev = { eventId: "lgasabc", bookingId: "b1", start: "2025-12-18T15:00:00.000Z", end: "2025-12-18T16:00:00.000Z", summary: "install (booked)", description: "Booking b1" };
    expect(await a.upsertEvent("me@example.com", ev, ctx, cfg)).toEqual({ ok: true });
    const insert = calls.find((c) => c.url.endsWith("/events"))!;
    expect(insert.url).toContain("/calendars/me%40example.com/events");
    expect(JSON.parse(insert.body)).toMatchObject({ id: "lgasabc", summary: "install (booked)", extendedProperties: { private: { lgasBookingId: "b1" } } });
    script = ({ method }) => ({ status: method === "POST" ? 409 : 200 }); // the id exists: overwrite
    expect(await a.upsertEvent("me@example.com", ev, ctx, cfg)).toEqual({ ok: true });
    expect(calls.at(-1)).toMatchObject({ method: "PUT" });
    script = () => ({ status: 404 });
    expect(await a.deleteEvent("me@example.com", "lgasabc", ctx, cfg)).toEqual({ ok: true }); // already gone is fine
    script = () => ({ status: 503, body: { error: "down" } });
    expect(await a.deleteEvent("me@example.com", "lgasabc", ctx, cfg)).toMatchObject({ ok: false, retryable: true });
    script = () => ({ status: 403 });
    expect(await a.upsertEvent("me@example.com", ev, ctx, cfg)).toMatchObject({ ok: false, retryable: false });
    script = () => ({ status: 200, body: { items: [{ id: "e1", etag: "x", status: "confirmed", start: { dateTime: "2025-12-18T10:00:00-07:00" }, end: { dateTime: "2025-12-18T11:00:00-07:00" } }, { id: "e2", start: { date: "2025-12-19" }, end: { date: "2025-12-20" }, transparency: "transparent", extendedProperties: { private: { lgasBookingId: "b9" } } }], nextSyncToken: "next" } });
    expect(await a.listChanges("me@example.com", "old", ctx, cfg)).toEqual({ ok: true, nextToken: "next", events: [{ id: "e1", etag: "x", status: "confirmed", start: "2025-12-18T10:00:00-07:00", end: "2025-12-18T11:00:00-07:00", transparent: false }, { id: "e2", status: "confirmed", startDate: "2025-12-19", endDate: "2025-12-20", transparent: true, bookingId: "b9" }] });
    expect(calls.at(-1)!.url).toContain("syncToken=old");
    script = () => ({ status: 410 });
    expect(await a.listChanges("me@example.com", "old", ctx, cfg)).toMatchObject({ ok: false, expired: true });
  });
});

describe("configuration and routes", () => {
  it("refuses booking without a database, an unknown adapter, and a bad window", async () => {
    const project = writeProject({ booking: { calendars: { main: CAL } } });
    await expect(boot(project)).rejects.toThrow(/booking.*needs engine mode/);
    await expect(bootBooking({ booking: { adapter: "nope" } })).rejects.toThrow(/unknown calendar adapter "nope"/);
    await expect(bootBooking({ calendars: { main: { ...CAL, hours: { mon: ["12:00-08:00"] } } } })).rejects.toThrow(/must open before it closes/);
    await expect(bootBooking({ calendars: { main: { ...CAL, timezone: "Mars/Olympus" } } })).rejects.toThrow(/unknown time zone/);
    await expect(bootBooking({ calendars: { main: { ...CAL, hours: {} } } })).rejects.toThrow(/no opening hours/);
    await expect(bootBooking({ calendars: { main: { ...CAL, externalId: "x" } } })).rejects.toThrow(/externalId needs a calendar adapter/);
  });

  it("serves slots, bookings, cancel, reschedule and sync over HTTP behind the admin key", async () => {
    const t = await bootBooking({ external: true });
    const id = await intake(t);
    const server = createHttpServer(t.engine);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const admin = { authorization: "Bearer admin-key-0123456789abc", "content-type": "application/json" };
      expect((await fetch(`${base}/v1/leads/${id}/slots`)).status).toBe(401);
      const sl = (await (await fetch(`${base}/v1/leads/${id}/slots?limit=2`, { headers: admin })).json()) as { slots: Slot[] };
      expect(sl.slots).toHaveLength(2);
      const made = await fetch(`${base}/v1/leads/${id}/bookings`, { method: "POST", headers: admin, body: JSON.stringify({ start: sl.slots[0]!.start }) });
      expect(made.status).toBe(201);
      const bk = (await made.json()) as { id: string };
      expect((await fetch(`${base}/v1/leads/${id}/bookings`, { method: "POST", headers: admin, body: JSON.stringify({ start: sl.slots[0]!.start, service: "storm" }) })).status).toBe(200); // the same booking again
      expect(((await (await fetch(`${base}/v1/leads/${id}/bookings`, { headers: admin })).json()) as { bookings: unknown[] }).bookings).toHaveLength(1);
      const mv = await fetch(`${base}/v1/bookings/${bk.id}/reschedule`, { method: "POST", headers: admin, body: JSON.stringify({ start: sl.slots[1]!.start }) });
      expect(mv.status).toBe(201);
      const mvId = ((await mv.json()) as { id: string }).id;
      expect((await fetch(`${base}/v1/bookings/${mvId}/cancel`, { method: "POST", headers: admin, body: JSON.stringify({ reason: "nope" }) })).status).toBe(200);
      expect((await fetch(`${base}/v1/calendars/main/sync`, { method: "POST", headers: admin, body: "{}" })).status).toBe(200);
      expect((await fetch(`${base}/v1/calendars/nope/sync`, { method: "POST", headers: admin, body: "{}" })).status).toBe(404);
      expect((await fetch(`${base}/v1/bookings/33333333-3333-4333-8333-333333333333/cancel`, { method: "POST", headers: admin, body: "{}" })).status).toBe(404);
    } finally {
      await new Promise((r) => server.close(r));
    }
    const bare = await boot();
    const s2 = createHttpServer(bare.engine);
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(s2.address() as { port: number }).port}/v1/leads/${id}/slots`, { headers: { authorization: "Bearer admin-key-0123456789abc" } });
      expect(res.status).toBe(404);
    } finally {
      await new Promise((r) => s2.close(r));
    }
  });
});

describe("recordOutcome on a calendar", () => {
  const outcomes = async (t: T, id: string) => (await t.engine.leadTimeline(T1, id)).filter((e) => e.type === "outcome.recorded");

  it("is off unless the calendar asks for it", async () => {
    const t = await bootBooking();
    const id = await intake(t);
    expect((await book(t, id, (await firstSlots(t, id))[0]!.start)).status).toBe(201);
    expect(await outcomes(t, id)).toHaveLength(0);
  });

  it("records booked once, however many visits the lead books, and cancelling keeps it", async () => {
    const t = await bootBooking({ calendars: { main: { ...CAL, recordOutcome: true } } });
    const id = await intake(t);
    const [first, , third] = await firstSlots(t, id);
    const made = await book(t, id, first!.start);
    await book(t, id, first!.start); // a retry
    expect((await book(t, id, third!.start)).status).toBe(201);
    await t.engine.cancelBooking(made.body.id as string, "cancelled");
    const got = await outcomes(t, id);
    expect(got).toHaveLength(1);
    expect(got[0]!.payload).toMatchObject({ kind: "booked", source: "booking" });
  });
});
