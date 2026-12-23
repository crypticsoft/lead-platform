import { eventIdFor, type Booking, type BookingCalendar, type BookingConfig, type CalendarAdapter, type ExternalEvent, type FetchLike } from "@lead-platform/contracts";
import { blocked, isOffered, isoInZone, MAX_RANGE_MS, narrow, openSlots, parseWindow, slotLabel, WEEKDAYS, zonedToUtc, type Range, type Rules } from "@lead-platform/kernel";
import type { Db, Row, Sql } from "./db.js";
import type { WorkRuntime } from "./enroll.js";
import { completeLeadTasks } from "./tasks.js";

/**
 * Calendars, slots and bookings (ported from lgas `calendar/*`). The calendars are configuration; a booking is a row.
 * What `slots` offers is exactly what `book` accepts (both use `@lead-platform/kernel` slots), and a per-calendar advisory
 * lock plus the overlap check, and the exclusion constraint where the database has it, make the loser of a race a
 * 409 `slot_taken`. Booking, cancelling and rescheduling are one transaction each. An outside calendar (a plugin) is kept
 * in step afterwards: a push of events and a pull of busy time, never inside a transaction.
 */
export interface BookingRuntime {
  cfg: BookingConfig;
  adapter?: CalendarAdapter<any>;
  fetch: FetchLike;
  now: () => number;
  timeoutMs: number;
  log: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  work?: () => WorkRuntime | undefined;
  /** Record the lead's `booked` outcome, for calendars with `recordOutcome`. Runs in the booking's transaction. */
  onBooked?: (q: Sql, tenantId: string, leadId: string) => Promise<void>;
  /** Push a change to the outside calendar right after it is made (off in tests, which sync by hand). */
  background?: boolean;
}

export type BookingFail = { status: "fail"; http: number; code: string; message: string; details?: Record<string, unknown> };
const bad = (http: number, code: string, message: string, details?: Record<string, unknown>): BookingFail => ({ status: "fail", http, code, message, ...(details ? { details } : {}) });

const MIN = 60_000;
const ms = (v: unknown) => new Date(v as string).getTime();
const ev = (q: Sql, tenantId: string, leadId: string, type: string, payload: unknown, at: string, actor: string) =>
  q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,$4,$5,$6)", [tenantId, leadId, type, actor, payload, at]);

interface BookingRow extends Row { id: string; lead_id: string; calendar_id: string; service: string; starts_at: string; ends_at: string; status: Booking["status"]; cancel_reason: string | null; rescheduled_to: string | null; rescheduled_from: string | null; sync_state: Booking["sync"]; created_at: string; version: number; external_event_id: string | null }

export function calendarOf(rt: BookingRuntime, tenantId: string, id: string): BookingCalendar | undefined {
  const c = rt.cfg.calendars[id];
  return c && c.tenant === tenantId ? c : undefined;
}

function windowsOf(c: BookingCalendar): Rules["windows"] {
  return WEEKDAYS.flatMap((d, weekday) => (c.hours[d] ?? []).map((w) => ({ weekday, ...parseWindow(w) })));
}
/** The calendar's rules as one service sees them, and how long the job takes. */
export function rulesFor(c: BookingCalendar, service: string): { rules: Rules; duration: number; mode: string } {
  const base: Rules = { timezone: c.timezone, step: c.slotStepMinutes, before: c.bufferBeforeMinutes, after: c.bufferAfterMinutes, notice: c.minNoticeMinutes, horizonDays: c.horizonDays, windows: windowsOf(c) };
  const s = c.services[service];
  if (!s) return { rules: base, duration: c.durationMinutes, mode: "book" };
  return { rules: narrow(base, { notice: s.minNoticeMinutes, horizonDays: s.horizonDays, weekdays: s.weekdays }), duration: s.durationMinutes ?? c.durationMinutes, mode: s.mode };
}

const out = (r: BookingRow, tz: string, synced: boolean): Booking => ({
  id: r.id, leadId: r.lead_id, calendarId: r.calendar_id, service: r.service, start: isoInZone(ms(r.starts_at), tz), end: isoInZone(ms(r.ends_at), tz), timezone: tz, status: r.status,
  cancelReason: r.cancel_reason, rescheduledTo: r.rescheduled_to, rescheduledFrom: r.rescheduled_from, sync: synced ? r.sync_state : null, createdAt: new Date(r.created_at).toISOString(),
});
const present = (rt: BookingRuntime, r: BookingRow): Booking => {
  const cal = rt.cfg.calendars[r.calendar_id];
  return out(r, cal?.timezone ?? "UTC", !!(cal?.externalId && rt.adapter));
};

/** Taken time: booked ranges (minus one booking being moved) and busy time pulled from the outside calendar. */
async function busyRanges(q: Sql, tenantId: string, calendarId: string, lo: number, hi: number, exceptBooking?: string): Promise<Range[]> {
  const rows = await q.query<{ blocked_from: string; blocked_to: string }>(
    "SELECT blocked_from, blocked_to FROM bookings WHERE tenant_id = $1 AND calendar_id = $2 AND status = 'booked' AND blocked_from < $4::timestamptz AND blocked_to > $3::timestamptz AND ($5::uuid IS NULL OR id <> $5::uuid)",
    [tenantId, calendarId, new Date(lo).toISOString(), new Date(hi).toISOString(), exceptBooking ?? null]);
  const busy = await q.query<{ value: { lo: number; hi: number } }>("SELECT value FROM kv WHERE tenant_id = $1 AND starts_with(key, $2)", [tenantId, `busy:${calendarId}:`]);
  return [...rows.map((r) => [ms(r.blocked_from), ms(r.blocked_to)] as Range), ...busy.map((b) => [b.value.lo, b.value.hi] as Range).filter((r) => r[0] < hi && r[1] > lo)];
}

export interface Target { calendarId: string; cal: BookingCalendar; service: string }

/** Which calendar and service: what was sent, else the tenant's only active calendar and the lead's service interest. */
export async function resolveTarget(q: Sql, rt: BookingRuntime, tenantId: string, leadId: string, o: { calendarId?: string | undefined; service?: string | undefined }): Promise<Target | BookingFail> {
  const lead = (await q.query<{ fields: Record<string, unknown> }>("SELECT fields FROM leads WHERE id = $1", [leadId]))[0];
  if (!lead) return bad(404, "not_found", "no such lead");
  let calendarId = o.calendarId;
  if (!calendarId) {
    const active = Object.entries(rt.cfg.calendars).filter(([, c]) => c.tenant === tenantId && c.active).map(([id]) => id);
    if (active.length !== 1) return bad(422, "calendar_required", "the tenant has no single active calendar; send calendarId");
    calendarId = active[0]!;
  }
  const cal = calendarOf(rt, tenantId, calendarId);
  if (!cal) return bad(404, "not_found", "no such calendar");
  if (!cal.active) return bad(422, "calendar_inactive", "calendar is not taking bookings");
  const f = lead.fields;
  const interest = o.service ?? [f.service, f.service_interest, f.serviceInterest].find((v) => typeof v === "string" && v);
  if (!interest) return bad(422, "service_required", "the lead has no service interest; send service");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(interest))) return bad(422, "validation_failed", `service "${String(interest)}" is not a service key`);
  return { calendarId, cal, service: String(interest) };
}

export type SlotsResult = { status: "ok"; calendarId: string; service: string; timezone: string; durationMinutes: number; slots: { start: string; end: string; label: string }[] } | BookingFail;

export async function listSlots(q: Sql, rt: BookingRuntime, tenantId: string, leadId: string, o: { calendarId?: string; service?: string; from?: number; limit?: number }): Promise<SlotsResult> {
  const t = await resolveTarget(q, rt, tenantId, leadId, o);
  if ("status" in t) return t;
  const { rules, duration, mode } = rulesFor(t.cal, t.service);
  if (mode !== "book") return bad(409, "not_bookable", `service ${t.service} is not booked by an agent`, { reason: mode });
  const now = rt.now();
  const from = Math.max(o.from ?? now, now);
  const to = Math.min(from + MAX_RANGE_MS, now + rules.horizonDays * 86_400_000);
  const taken = await busyRanges(q, tenantId, t.calendarId, from - 86_400_000, to + 86_400_000);
  const slots = openSlots(rules, duration, from, to, now, taken).slice(0, Math.min(Math.max(o.limit ?? 3, 1), 20));
  return { status: "ok", calendarId: t.calendarId, service: t.service, timezone: t.cal.timezone, durationMinutes: duration, slots: slots.map(([s, e]) => ({ start: isoInZone(s, t.cal.timezone), end: isoInZone(e, t.cal.timezone), label: slotLabel(s, t.cal.timezone) })) };
}

const lock = (q: Sql, tenantId: string, calendarId: string) => q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`booking:${tenantId}:${calendarId}`]);
const syncPending = (rt: BookingRuntime, cal: BookingCalendar) => (cal.externalId && rt.adapter ? "pending" : null);

/** Is `start` something booking accepts, and is it free (apart from `except`, a booking being moved)? */
async function checkSlot(q: Sql, rt: BookingRuntime, tenantId: string, t: Target, start: number, end: number | undefined, except?: string): Promise<{ start: number; end: number; duration: number } | BookingFail> {
  const { rules, duration, mode } = rulesFor(t.cal, t.service);
  if (mode !== "book") return bad(409, "not_bookable", `service ${t.service} is not booked by an agent`, { reason: mode });
  if (end !== undefined && end !== start + duration * MIN) return bad(422, "validation_failed", `end must be start + ${duration} minutes`);
  if (!isOffered(rules, duration, start, rt.now())) return bad(422, "slot_unavailable", "that start is not an offered slot");
  const b = blocked(start, duration, rules);
  if ((await busyRanges(q, tenantId, t.calendarId, b[0], b[1], except)).some((x) => b[0] < x[1] && x[0] < b[1])) return bad(409, "slot_taken", "that slot was just taken");
  return { start, end: start + duration * MIN, duration };
}

export type BookResult = { status: "ok"; booking: Booking; created: boolean } | BookingFail;

export async function book(q: Sql, rt: BookingRuntime, tenantId: string, leadId: string, i: { start: string; end?: string; calendarId?: string; service?: string; notes?: string; actor: string }): Promise<BookResult> {
  const start = Date.parse(i.start);
  if (!Number.isFinite(start) || !/[zZ]|[+-]\d\d:?\d\d$/.test(i.start)) return bad(422, "validation_failed", "start must be an ISO time with an offset");
  const t = await resolveTarget(q, rt, tenantId, leadId, i);
  if ("status" in t) return t;
  await lock(q, tenantId, t.calendarId);
  // The same booking again (an agent retry) is the booking, not a conflict with itself.
  const same = (await q.query<BookingRow>("SELECT * FROM bookings WHERE tenant_id = $1 AND lead_id = $2 AND calendar_id = $3 AND starts_at = $4::timestamptz AND status = 'booked'", [tenantId, leadId, t.calendarId, new Date(start).toISOString()]))[0];
  if (same) return { status: "ok", booking: present(rt, same), created: false };
  const ok = await checkSlot(q, rt, tenantId, t, start, i.end ? Date.parse(i.end) : undefined);
  if ("status" in ok) return ok;
  const { rules } = rulesFor(t.cal, t.service);
  const b = blocked(ok.start, ok.duration, rules);
  const at = new Date(rt.now()).toISOString();
  const row = (await q.query<BookingRow>(
    "INSERT INTO bookings (tenant_id, lead_id, calendar_id, service, starts_at, ends_at, blocked_from, blocked_to, notes, sync_state, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
    [tenantId, leadId, t.calendarId, t.service, new Date(ok.start).toISOString(), new Date(ok.end).toISOString(), new Date(b[0]).toISOString(), new Date(b[1]).toISOString(), i.notes ?? null, syncPending(rt, t.cal), at]))[0]!;
  // Notes live in the timeline event only; the calendar copy carries the service and nothing about the person.
  await ev(q, tenantId, leadId, "booking.created", { bookingId: row.id, calendarId: t.calendarId, service: t.service, start: isoInZone(ok.start, t.cal.timezone), end: isoInZone(ok.end, t.cal.timezone), ...(i.notes ? { notes: i.notes } : {}) }, at, i.actor);
  const work = rt.work?.();
  if (work) await completeLeadTasks(q, work, tenantId, leadId, "booked", i.actor);
  if (t.cal.recordOutcome) await rt.onBooked?.(q, tenantId, leadId);
  return { status: "ok", booking: present(rt, row), created: true };
}

export type ChangeResult = { status: "ok"; booking: Booking; changed: boolean } | BookingFail;

export async function cancelBooking(q: Sql, rt: BookingRuntime, tenantId: string, id: string, reason: string, actor: string): Promise<ChangeResult> {
  const found = (await q.query<BookingRow>("SELECT * FROM bookings WHERE id = $1", [id]))[0];
  if (!found) return bad(404, "not_found", "no such booking");
  await lock(q, tenantId, found.calendar_id);
  const r = (await q.query<BookingRow>("SELECT * FROM bookings WHERE id = $1 FOR UPDATE", [id]))[0]!;
  if (r.status === "cancelled") return { status: "ok", booking: present(rt, r), changed: false };
  if (r.status === "rescheduled") return bad(409, "conflict", "the booking was rescheduled; cancel the new one");
  const cal = rt.cfg.calendars[r.calendar_id];
  const at = new Date(rt.now()).toISOString();
  const u = (await q.query<BookingRow>("UPDATE bookings SET status = 'cancelled', cancel_reason = $2, version = version + 1, sync_state = CASE WHEN $3::boolean THEN 'pending' ELSE sync_state END WHERE id = $1 RETURNING *", [id, reason, !!(cal?.externalId && rt.adapter)]))[0]!;
  await ev(q, tenantId, r.lead_id, "booking.cancelled", { bookingId: id, calendarId: r.calendar_id, reason }, at, actor);
  return { status: "ok", booking: present(rt, u), changed: true };
}

export async function rescheduleBooking(q: Sql, rt: BookingRuntime, tenantId: string, id: string, i: { start: string; actor: string }): Promise<ChangeResult> {
  const start = Date.parse(i.start);
  if (!Number.isFinite(start) || !/[zZ]|[+-]\d\d:?\d\d$/.test(i.start)) return bad(422, "validation_failed", "start must be an ISO time with an offset");
  const found = (await q.query<BookingRow>("SELECT * FROM bookings WHERE id = $1", [id]))[0];
  if (!found) return bad(404, "not_found", "no such booking");
  await lock(q, tenantId, found.calendar_id);
  const old = (await q.query<BookingRow>("SELECT * FROM bookings WHERE id = $1 FOR UPDATE", [id]))[0]!;
  if (old.status !== "booked") return bad(409, "conflict", `the booking is ${old.status}`);
  const cal = calendarOf(rt, tenantId, old.calendar_id);
  if (!cal) return bad(404, "not_found", "the booking's calendar is no longer configured");
  const t: Target = { calendarId: old.calendar_id, cal, service: old.service };
  const ok = await checkSlot(q, rt, tenantId, t, start, undefined, id);
  if ("status" in ok) return ok; // nothing was written: the original stays booked
  const b = blocked(ok.start, ok.duration, rulesFor(cal, old.service).rules);
  const at = new Date(rt.now()).toISOString();
  // The old row stops being booked first, so the new one (which may overlap it) is accepted.
  await q.query("UPDATE bookings SET status = 'rescheduled', version = version + 1, sync_state = CASE WHEN $2::boolean THEN 'pending' ELSE sync_state END WHERE id = $1", [id, !!(cal.externalId && rt.adapter)]);
  const row = (await q.query<BookingRow>(
    "INSERT INTO bookings (tenant_id, lead_id, calendar_id, service, starts_at, ends_at, blocked_from, blocked_to, rescheduled_from, sync_state, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
    [tenantId, old.lead_id, old.calendar_id, old.service, new Date(ok.start).toISOString(), new Date(ok.end).toISOString(), new Date(b[0]).toISOString(), new Date(b[1]).toISOString(), id, syncPending(rt, cal), at]))[0]!;
  await q.query("UPDATE bookings SET rescheduled_to = $2 WHERE id = $1", [id, row.id]);
  await ev(q, tenantId, old.lead_id, "booking.rescheduled", { fromBookingId: id, toBookingId: row.id, calendarId: old.calendar_id, start: isoInZone(ok.start, cal.timezone), end: isoInZone(ok.end, cal.timezone) }, at, i.actor);
  return { status: "ok", booking: present(rt, row), changed: true };
}

export async function listBookings(q: Sql, rt: BookingRuntime, leadId: string): Promise<Booking[]> {
  return (await q.query<BookingRow>("SELECT * FROM bookings WHERE lead_id = $1 ORDER BY starts_at, created_at", [leadId])).map((r) => present(rt, r));
}

// ---------------------------------------------------------------------------------------------------- outside calendar
export interface SyncReport { pushed: number; deleted: number; failed: number; busyUpserted: number; busyRemoved: number; cancelledByProvider: number; fullResync: boolean; skipped?: "locked" }

const ctxFor = (rt: BookingRuntime, key: string) => ({ idempotencyKey: key, fetch: rt.fetch, now: rt.now, timeoutMs: rt.timeoutMs });

/** All-day events are busy from local midnight to local midnight (the end date is exclusive). */
function busyRange(e: ExternalEvent, tz: string): [number, number] | undefined {
  if (e.start && e.end) return [Date.parse(e.start), Date.parse(e.end)];
  if (e.startDate && e.endDate) {
    const day = (s: string) => { const [y, m, d] = s.split("-").map(Number); return zonedToUtc(y!, m!, d!, 0, tz); };
    return [day(e.startDate), day(e.endDate)];
  }
  return undefined;
}

async function acquire(db: Db, rt: BookingRuntime, tenantId: string, calendarId: string): Promise<boolean> {
  return db.tx(async (q) => {
    await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`synclease:${calendarId}`]);
    const key = `sync-lease:${calendarId}`;
    const cur = (await q.query<{ expires_at: string | null }>("SELECT expires_at FROM kv WHERE tenant_id = $1 AND key = $2", [tenantId, key]))[0];
    const now = rt.now();
    if (cur?.expires_at && ms(cur.expires_at) > now) return false;
    await q.query("DELETE FROM kv WHERE tenant_id = $1 AND key = $2", [tenantId, key]);
    await q.query("INSERT INTO kv (tenant_id, key, value, expires_at) VALUES ($1,$2,'true'::jsonb,$3)", [tenantId, key, new Date(now + 5 * MIN).toISOString()]);
    return true;
  });
}
const release = (db: Db, tenantId: string, calendarId: string) => db.tx((q) => q.query("DELETE FROM kv WHERE tenant_id = $1 AND key = $2", [tenantId, `sync-lease:${calendarId}`]));

/**
 * Push first (so our own fresh events are recorded before the pull sees them), then pull, under the calendar's lease.
 * A provider error is recorded per booking and retried at the next sync. Another sync running: nothing happens.
 */
export async function syncCalendar(db: Db, rt: BookingRuntime, tenantId: string, calendarId: string): Promise<SyncReport | BookingFail> {
  const cal = calendarOf(rt, tenantId, calendarId);
  if (!cal) return bad(404, "not_found", "no such calendar");
  if (!cal.externalId || !rt.adapter) return bad(409, "not_linked", "the calendar has no outside calendar (adapter and externalId)");
  const report: SyncReport = { pushed: 0, deleted: 0, failed: 0, busyUpserted: 0, busyRemoved: 0, cancelledByProvider: 0, fullResync: false };
  if (!(await acquire(db, rt, tenantId, calendarId))) return { ...report, skipped: "locked" };
  try {
    await push(db, rt, rt.adapter, tenantId, calendarId, cal, report);
    await pull(db, rt, rt.adapter, tenantId, calendarId, cal, report);
  } finally {
    await release(db, tenantId, calendarId);
  }
  rt.log("info", "calendar.synced", { calendarId, ...report });
  return report;
}

async function push(db: Db, rt: BookingRuntime, a: CalendarAdapter<any>, tenantId: string, calendarId: string, cal: BookingCalendar, report: SyncReport): Promise<void> {
  const rows = await db.tenantTx(tenantId, (q) => q.query<BookingRow>("SELECT * FROM bookings WHERE tenant_id = $1 AND calendar_id = $2 AND sync_state IN ('pending','failed') ORDER BY created_at, id", [tenantId, calendarId]));
  for (const b of rows) {
    const eventId = b.external_event_id ?? eventIdFor(b.id);
    const ctx = ctxFor(rt, `${eventId}:${b.version}`);
    let state: "synced" | "failed" = "synced";
    let err: string | null = null;
    try {
      const r = b.status === "booked"
        ? await a.upsertEvent(cal.externalId!, { eventId, bookingId: b.id, start: new Date(ms(b.starts_at)).toISOString(), end: new Date(ms(b.ends_at)).toISOString(), summary: `${b.service.replace(/_/g, " ")} (booked)`, description: `Booking ${b.id}` }, ctx, rt.cfg.config)
        // Delete even when no event id was recorded: a push can create the event and then lose the version check to a cancel.
        : await a.deleteEvent(cal.externalId!, eventId, ctx, rt.cfg.config);
      if (r.ok) b.status === "booked" ? report.pushed++ : report.deleted++;
      else { state = "failed"; err = r.error.slice(0, 200); }
    } catch (e) {
      state = "failed"; err = (e as Error).message.slice(0, 200);
    }
    if (state === "failed") { report.failed++; rt.log("warn", "calendar.push_failed", { bookingId: b.id, error: err }); }
    // Only if unchanged since read: a cancel that landed meanwhile bumped the version and stays pending.
    await db.tenantTx(tenantId, (q) => q.query("UPDATE bookings SET sync_state = $2, sync_error = $3, external_event_id = $4 WHERE id = $1 AND version = $5", [b.id, state, err, eventId, b.version]));
  }
}

async function pull(db: Db, rt: BookingRuntime, a: CalendarAdapter<any>, tenantId: string, calendarId: string, cal: BookingCalendar, report: SyncReport): Promise<void> {
  const tokenKey = `sync:${calendarId}`;
  let token = (await db.tenantTx(tenantId, (q) => q.query<{ value: { token: string } }>("SELECT value FROM kv WHERE tenant_id = $1 AND key = $2", [tenantId, tokenKey])))[0]?.value.token ?? null;
  let r = await a.listChanges(cal.externalId!, token, ctxFor(rt, `${calendarId}:pull`), rt.cfg.config);
  if (!r.ok && r.expired) { token = null; r = await a.listChanges(cal.externalId!, null, ctxFor(rt, `${calendarId}:pull`), rt.cfg.config); }
  if (!r.ok) { report.failed++; rt.log("warn", "calendar.pull_failed", { calendarId, error: r.error }); return; }
  const full = token === null;
  report.fullResync = full;
  await db.tenantTx(tenantId, async (q) => {
    if (full) {
      // A full listing is the whole truth: busy rows it does not mention are gone.
      const seen = new Set(r.events.filter((e) => !e.bookingId && e.status !== "cancelled" && !e.transparent).map((e) => `busy:${calendarId}:${e.id}`));
      for (const k of await q.query<{ key: string }>("SELECT key FROM kv WHERE tenant_id = $1 AND starts_with(key, $2)", [tenantId, `busy:${calendarId}:`])) {
        if (!seen.has(k.key)) { await q.query("DELETE FROM kv WHERE tenant_id = $1 AND key = $2", [tenantId, k.key]); report.busyRemoved++; }
      }
    }
    for (const e of r.events) {
      const ours = (await q.query<BookingRow>("SELECT * FROM bookings WHERE tenant_id = $1 AND calendar_id = $2 AND external_event_id = $3", [tenantId, calendarId, e.id]))[0];
      if (!ours && e.bookingId) continue; // ours but not (yet) recorded as pushed, or another calendar's: not busy time
      if (ours) {
        // Deleted on the outside: the booking is cancelled here too. A move on the outside is ignored: reschedule here instead.
        if (e.status === "cancelled" && ours.status === "booked" && ours.sync_state === "synced") {
          const c = await cancelBooking(q, rt, tenantId, ours.id, "external", "calendar");
          if (c.status === "ok") { await q.query("UPDATE bookings SET sync_state = 'synced' WHERE id = $1", [ours.id]); report.cancelledByProvider++; }
        }
        continue;
      }
      const key = `busy:${calendarId}:${e.id}`;
      const range = busyRange(e, cal.timezone);
      if (e.status === "cancelled" || e.transparent || !range) {
        if ((await q.query("DELETE FROM kv WHERE tenant_id = $1 AND key = $2 RETURNING 1", [tenantId, key])).length) report.busyRemoved++;
        continue;
      }
      await q.query("DELETE FROM kv WHERE tenant_id = $1 AND key = $2", [tenantId, key]);
      await q.query("INSERT INTO kv (tenant_id, key, value) VALUES ($1,$2,$3)", [tenantId, key, { lo: range[0], hi: range[1], ...(e.etag ? { etag: e.etag } : {}) }]);
      report.busyUpserted++;
    }
    await q.query("DELETE FROM kv WHERE tenant_id = $1 AND key = $2", [tenantId, tokenKey]);
    await q.query("INSERT INTO kv (tenant_id, key, value) VALUES ($1,$2,$3)", [tenantId, tokenKey, { token: r.nextToken }]);
  });
}
