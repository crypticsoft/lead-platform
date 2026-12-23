import { describe, expect, it } from "vitest";
import { blocked, isOffered, isoInZone, narrow, openSlots, parseWindow, slotLabel, type Rules } from "../src/index.js";

// Ported from lgas core/tests/test_calendar_slots.py. 2026-11-09 is a Monday; Phoenix has no DST.
const PHX = "America/Phoenix";
const MIN = 60_000;
const local = (h: number, m = 0, day = 0) => Date.UTC(2026, 10, 9 + day, h + 7, m); // Phoenix is UTC-7
const rules = (o: Partial<Rules> = {}): Rules => ({ timezone: PHX, step: 30, before: 0, after: 30, notice: 0, horizonDays: 30, windows: [{ weekday: 0, opens: 480, closes: 720 }], ...o });
const hhmm = (out: readonly (readonly [number, number])[], tz = PHX) => out.map(([s]) => slotLabel(s, tz).split(", ")[1]!.replace(/ (AM|PM)/, (_m, ap) => ap).replace(/^(\d+):(\d+)(AM|PM)$/, (_x, h, mi, ap) => `${String((Number(h) % 12) + (ap === "PM" ? 12 : 0)).padStart(2, "0")}:${mi}`));
const EARLY = local(0);
const DAY = [local(0), local(23, 59)] as const;

describe("slot arithmetic (ported from lgas)", () => {
  it("the grid starts at opens and the job must fit inside the window", () => {
    const out = openSlots(rules(), 60, ...DAY, EARLY);
    expect(hhmm(out)).toEqual(["08:00", "08:30", "09:00", "09:30", "10:00", "10:30", "11:00"]);
    expect(out.every(([s, e]) => e - s === 60 * MIN)).toBe(true);
    expect(openSlots(rules(), 300, ...DAY, EARLY)).toEqual([]);
  });
  it("other weekdays are closed; notice and horizon hide slots", () => {
    expect(openSlots(rules(), 60, local(0, 0, 1), local(23, 0, 1), EARLY)).toEqual([]);
    expect(hhmm(openSlots(rules({ notice: 120 }), 60, ...DAY, local(7, 15)))[0]).toBe("09:30");
    expect(openSlots(rules({ horizonDays: 3 }), 60, local(0, 0, 7), local(23, 0, 7), EARLY)).toEqual([]);
    expect(openSlots(rules({ horizonDays: 8 }), 60, local(0, 0, 7), local(23, 0, 7), EARLY)).not.toEqual([]);
  });
  it("a booking blocks its job plus buffers; a new job keeps its own after-buffer", () => {
    const r = rules();
    expect(hhmm(openSlots(r, 60, ...DAY, EARLY, [blocked(local(9), 60, r)]))).toEqual(["10:30", "11:00"]);
  });
  it("a buffer before widens the block backwards", () => {
    const r = rules({ before: 30, after: 0 });
    expect(hhmm(openSlots(r, 60, ...DAY, EARLY, [blocked(local(10), 60, r)]))).toEqual(["08:00", "08:30"]);
    const longer = rules({ before: 30, after: 0, windows: [{ weekday: 0, opens: 480, closes: 780 }] });
    expect(hhmm(openSlots(longer, 60, ...DAY, EARLY, [blocked(local(10), 60, longer)]))).toEqual(["08:00", "08:30", "11:30", "12:00"]);
  });
  it("back to back is allowed with no buffers; two windows make a lunch break; a window can close at midnight", () => {
    const r = rules({ after: 0 });
    const got = hhmm(openSlots(r, 60, ...DAY, EARLY, [blocked(local(9), 60, r)]));
    expect(got).toContain("08:00");
    expect(got).toContain("10:00");
    expect(hhmm(openSlots(rules({ step: 60, windows: [{ weekday: 0, opens: 480, closes: 600 }, { weekday: 0, opens: 780, closes: 900 }] }), 60, ...DAY, EARLY))).toEqual(["08:00", "09:00", "13:00", "14:00"]);
    expect(hhmm(openSlots(rules({ step: 60, windows: [{ weekday: 0, opens: 1320, closes: 1440 }] }), 60, ...DAY, EARLY))).toEqual(["22:00", "23:00"]);
  });
  it("the range is half-open on the start", () => {
    expect(hhmm(openSlots(rules(), 60, local(9), local(10), EARLY))).toEqual(["09:00", "09:30"]);
  });
  it("spring forward skips wall times that do not exist", () => {
    const ny = "America/New_York";
    const r: Rules = { timezone: ny, step: 30, before: 0, after: 0, notice: 0, horizonDays: 30, windows: [{ weekday: 6, opens: 60, closes: 240 }] };
    const sun = Date.UTC(2026, 2, 8, 5); // midnight in New York on the day of the change (UTC-5)
    const out = openSlots(r, 30, sun, sun + 24 * 60 * MIN, sun - 24 * 60 * MIN);
    expect(hhmm(out, ny)).toEqual(["01:00", "01:30", "03:00", "03:30"]);
  });
  it("is offered needs the grid, the hours and the notice", () => {
    const r = rules({ notice: 60 });
    expect(isOffered(r, 60, local(9), local(7, 59))).toBe(true);
    expect(isOffered(r, 60, local(9, 10), EARLY)).toBe(false);
    expect(isOffered(r, 60, local(11, 30), EARLY)).toBe(false);
    expect(isOffered(r, 60, local(9), local(8, 30))).toBe(false);
  });
  it("a service can only tighten the calendar, and keeps only its own weekdays", () => {
    const base = rules({ notice: 120, horizonDays: 30, windows: [{ weekday: 0, opens: 480, closes: 720 }, { weekday: 5, opens: 480, closes: 720 }] });
    const n = narrow(base, { notice: 1440, horizonDays: 7, weekdays: [0] });
    expect([n.notice, n.horizonDays, n.windows.map((w) => w.weekday)]).toEqual([1440, 7, [0]]);
    const looser = narrow(base, { notice: 30, horizonDays: 90 });
    expect([looser.notice, looser.horizonDays]).toEqual([120, 30]);
    expect(narrow(base)).toEqual(base);
    const r = narrow(rules({ notice: 120, windows: [0, 1, 5].map((weekday) => ({ weekday, opens: 480, closes: 720 })) }), { notice: 1440, weekdays: [0, 1] });
    expect(isOffered(r, 60, local(8), local(6))).toBe(false); // Monday 08:00, two hours out
    expect(isOffered(r, 60, local(8, 0, 1), local(6))).toBe(true); // Tuesday 08:00, a day and two hours out
  });
  it("parses windows and says times the same way for everyone", () => {
    expect(parseWindow("08:00-12:30")).toEqual({ opens: 480, closes: 750 });
    expect(parseWindow("22:00-24:00")).toEqual({ opens: 1320, closes: 1440 });
    for (const bad of ["8-12", "12:00-08:00", "08:00-25:00", "08:60-09:00"]) expect(() => parseWindow(bad)).toThrow();
    expect(slotLabel(local(9), PHX)).toBe("Mon Nov 9, 9:00 AM");
    expect(slotLabel(local(12), PHX)).toBe("Mon Nov 9, 12:00 PM");
    expect(slotLabel(local(0), PHX)).toBe("Mon Nov 9, 12:00 AM");
    expect(isoInZone(local(9), PHX)).toBe("2026-11-09T09:00:00-07:00");
    expect(isoInZone(Date.UTC(2026, 0, 1), "UTC")).toBe("2026-01-01T00:00:00Z");
  });
});
