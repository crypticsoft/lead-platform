import { localTime, zonedToUtc } from "./send-gate.js";

/**
 * Slot arithmetic (ported from lgas `calendar/slots.py`). Pure: no database, no clock; times are epoch ms.
 *
 * A slot is a job start on the calendar's step grid (each opening window's `opens` + k * step, local time) whose job fits
 * inside the window, at least `notice` minutes after now and at most `horizonDays` ahead. Its blocked range is the job
 * widened by the buffers; a slot is open when its blocked range overlaps no busy range. Booking compares exactly these
 * blocked ranges, so what this module offers is what booking accepts.
 */
export type Range = readonly [lo: number, hi: number]; // half-open [lo, hi)

export interface Window { /** 0 = Monday */ weekday: number; /** minutes after local midnight */ opens: number; /** up to 1440 */ closes: number }
export interface Rules { timezone: string; step: number; before: number; after: number; notice: number; horizonDays: number; windows: readonly Window[] }

const MIN = 60_000;
const DAY = 86_400_000;
export const MAX_RANGE_MS = 31 * DAY;

/**
 * The calendar's rules as one service sees them: its own notice and horizon can only tighten the calendar's (the larger
 * notice, the smaller horizon), and its weekdays keep only the opening windows on those days. Undefined means "the calendar's".
 */
export function narrow(r: Rules, o: { notice?: number | undefined; horizonDays?: number | undefined; weekdays?: readonly number[] | undefined } = {}): Rules {
  return {
    ...r,
    notice: o.notice === undefined ? r.notice : Math.max(r.notice, o.notice),
    horizonDays: o.horizonDays === undefined ? r.horizonDays : Math.min(r.horizonDays, o.horizonDays),
    windows: o.weekdays === undefined ? r.windows : r.windows.filter((w) => o.weekdays!.includes(w.weekday)),
  };
}

export const blocked = (start: number, duration: number, r: Rules): Range => [start - r.before * MIN, start + (duration + r.after) * MIN];
const overlaps = (a: Range, b: Range) => a[0] < b[1] && b[0] < a[1];
const weekdayOf = (y: number, m: number, d: number) => (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;

function* candidates(r: Rules, duration: number, y: number, m: number, d: number): Generator<number> {
  const wd = weekdayOf(y, m, d);
  for (const w of r.windows) {
    if (w.weekday !== wd) continue;
    for (let t = w.opens; t + duration <= w.closes; t += r.step) {
      // Wall-clock arithmetic, then the zone: 09:00 stays 09:00 across a DST change. A wall time that does not exist
      // (spring forward) is skipped; an ambiguous one (fall back) takes its first occurrence.
      const ms = zonedToUtc(y, m, d, t * 60, r.timezone);
      const l = localTime(ms, r.timezone);
      if (l.sec === t * 60 && l.y === y && l.m === m && l.d === d) yield ms;
    }
  }
}

/** Open slots whose start is in [from, to), ascending. `busy` are blocked ranges already taken. */
export function openSlots(r: Rules, duration: number, from: number, to: number, now: number, busy: readonly Range[] = []): Range[] {
  if (to <= from) return [];
  const earliest = Math.max(from, now + r.notice * MIN);
  const latest = Math.min(to, now + r.horizonDays * DAY);
  if (latest <= earliest) return [];
  const a = localTime(earliest, r.timezone);
  const z = localTime(latest, r.timezone);
  const out: Range[] = [];
  for (let day = Date.UTC(a.y, a.m - 1, a.d); day <= Date.UTC(z.y, z.m - 1, z.d); day += DAY) {
    const dt = new Date(day);
    for (const start of candidates(r, duration, dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())) {
      if (!(earliest <= start && start < latest)) continue;
      const b = blocked(start, duration, r);
      if (busy.some((x) => overlaps(b, x))) continue;
      out.push([start, start + duration * MIN]);
    }
  }
  return out.sort((x, y) => x[0] - y[0]);
}

/** Would `start` be offered on an empty calendar? (Bookings are the database's job.) */
export const isOffered = (r: Rules, duration: number, start: number, now: number): boolean => openSlots(r, duration, start, start + 1, now).some(([s]) => s === start);

/** "HH:MM-HH:MM" -> a window's minutes. */
export function parseWindow(s: string): { opens: number; closes: number } {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`invalid window "${s}" (use HH:MM-HH:MM)`);
  const opens = Number(m[1]) * 60 + Number(m[2]);
  const closes = Number(m[3]) * 60 + Number(m[4]);
  if (Number(m[2]) > 59 || Number(m[4]) > 59 || closes > 1440 || opens >= closes) throw new Error(`invalid window "${s}": it must open before it closes, within one day`);
  return { opens, closes };
}

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/** An instant as ISO with the zone's offset (`2026-12-15T09:00:00-06:00`), so the one who reads it sees the calendar's wall time. */
export function isoInZone(ms: number, tz: string): string {
  const l = localTime(ms, tz);
  const off = Math.round((Date.UTC(l.y, l.m - 1, l.d) + l.sec * 1000 - Math.floor(ms / 1000) * 1000) / MIN);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const sign = off < 0 ? "-" : "+";
  return `${p(l.y, 4)}-${p(l.m)}-${p(l.d)}T${p(Math.floor(l.sec / 3600))}:${p(Math.floor((l.sec % 3600) / 60))}:${p(l.sec % 60)}${off === 0 ? "Z" : `${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`}`;
}

/** The start said in the calendar's zone, always `Tue Dec 15, 9:00 AM` (weekday, month, day, 12-hour time; no locale). */
export function slotLabel(ms: number, tz: string): string {
  const l = localTime(ms, tz);
  const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][weekdayOf(l.y, l.m, l.d)]!;
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][l.m - 1]!;
  const h = Math.floor(l.sec / 3600);
  return `${wd} ${mon} ${l.d}, ${h % 12 === 0 ? 12 : h % 12}:${String(Math.floor((l.sec % 3600) / 60)).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** Service booking modes: only `book` lets an agent book; the others are dispatched, called back, or not offered. */
export const BOOKING_MODES = ["book", "emergency_dispatch", "callback_request", "unavailable"] as const;
export type BookingMode = (typeof BOOKING_MODES)[number];
