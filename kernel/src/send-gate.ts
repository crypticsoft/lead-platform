/**
 * The send gate: a PURE function, no I/O, so every verdict is unit-testable. Ported from lgas `engagement/gate.py`.
 *
 * Order: recipient, consent, suppression, quiet hours. The first that fails decides.
 * Email skips consent and quiet hours (not suppression); sms and call are subject to all four.
 * Quiet hours are kept in each of the recipient's possible zones (`recipientTzs`); the tenant's zone is used only when
 * none is known. Times are epoch milliseconds; the clock is the caller's.
 */
import type { Channel } from "@lead-platform/contracts";

export const CONSENT_CHANNELS: ReadonlySet<Channel> = new Set(["sms", "call"]);
export const QUIET_CHANNELS: ReadonlySet<Channel> = new Set(["sms", "call"]);

export interface ConsentRow {
  granted: boolean;
  /** When the row was recorded; the latest row for the channel decides. */
  at: number;
}

export type BlockReason = "no_recipient" | "no_consent" | "suppressed" | "handed_off";
export interface Verdict {
  /** pending = clear to send. */
  status: "pending" | "deferred" | "blocked";
  reason?: BlockReason | "quiet_hours";
  /** Set only when deferred: the instant to try again. */
  deferUntil?: number;
  /** Quiet hours would have deferred, but an exemption applied. */
  exemption?: "emergency" | "reply_window";
}

const CLEAR: Verdict = { status: "pending" };

/**
 * The contact's latest consent row decides (a revocation is a later row). Ties: the later entry in the list wins, so
 * callers pass rows ordered by (at, seq). No rows: not granted.
 */
export function latestConsentGranted(rows: readonly ConsentRow[]): boolean {
  let best: ConsentRow | undefined;
  for (const r of rows) if (!best || r.at >= best.at) best = r;
  return best?.granted ?? false;
}

// ---- time zones (Intl only: pure, no clock) ---------------------------------------------------------------------------
const fmt = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    fmt.set(tz, f);
  }
  return f;
}

export interface LocalTime { y: number; m: number; d: number; /** seconds into the local day */ sec: number }

export function localTime(ms: number, tz: string): LocalTime {
  const p: Record<string, number> = {};
  for (const x of formatter(tz).formatToParts(new Date(Math.floor(ms / 1000) * 1000))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { y: p.year!, m: p.month!, d: p.day!, sec: p.hour! * 3600 + p.minute! * 60 + p.second! };
}

/** Offset of `tz` from UTC at an instant, in ms. */
function offsetAt(ms: number, tz: string): number {
  const l = localTime(ms, tz);
  return Date.UTC(l.y, l.m - 1, l.d) + l.sec * 1000 - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in a zone. Across a DST change the first (earlier) offset wins, like Python's fold=0. */
export function zonedToUtc(y: number, m: number, d: number, sec: number, tz: string): number {
  const naive = Date.UTC(y, m - 1, d) + sec * 1000;
  const o1 = offsetAt(naive, tz);
  const t1 = naive - o1;
  const o2 = offsetAt(t1, tz);
  if (o1 === o2) return t1;
  const t2 = naive - o2;
  return offsetAt(t2, tz) === o2 ? t2 : t1;
}

/** "20:00" -> seconds into the day. Throws on a malformed value. */
export function clockSeconds(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(hhmm.trim());
  if (!m || Number(m[1]) > 24 || Number(m[2]) > 59) throw new Error(`invalid time of day "${hhmm}" (use HH:MM)`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

export function inQuietHours(sec: number, start: number, end: number): boolean {
  if (start === end) return false; // an empty window
  if (start < end) return start <= sec && sec < end;
  return sec >= start || sec < end; // crosses midnight (20:00-08:00)
}

/**
 * UTC instant the quiet window containing `now` ends, or undefined when `now` is outside the window. Wall-clock
 * arithmetic happens in the zone (date + 1, never "+ 24 h"), so a DST change inside the window moves the UTC answer by
 * an hour rather than breaking it.
 */
export function quietHoursEnd(now: number, tz: string, start: number, end: number): number | undefined {
  const l = localTime(now, tz);
  if (!inQuietHours(l.sec, start, end)) return undefined;
  const next = start > end && l.sec >= start; // evening part of a midnight-crossing window: ends tomorrow morning
  const day = new Date(Date.UTC(l.y, l.m - 1, l.d + (next ? 1 : 0)));
  return zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), end, tz);
}

/**
 * First UTC instant at or after `now` that is outside the quiet window in every zone, or undefined when `now` already
 * is. Each step jumps to the latest end among the zones that are quiet; a jump can land inside another zone's next
 * window, so it repeats until none is quiet. If the zones never share an open hour it gives up after a day and returns
 * the last end found: the message stays deferred and is re-evaluated then.
 */
export function quietHoursEndInAll(now: number, tzs: readonly string[], start: number, end: number): number | undefined {
  let at = now;
  let moved = false;
  for (let i = 0; i < 2 * tzs.length + 2; i++) {
    const ends = tzs.map((tz) => quietHoursEnd(at, tz, start, end)).filter((e): e is number => e !== undefined);
    if (!ends.length) return moved ? at : undefined;
    at = Math.max(...ends);
    moved = true;
    if (at - now > 86_400_000) break;
  }
  return at;
}

export interface GateInput {
  channel: Channel;
  hasRecipient: boolean;
  consents: readonly ConsentRow[];
  suppressed: boolean;
  now: number;
  /** The tenant's zone: the fallback. */
  tz: string;
  quietStart: number;
  quietEnd: number;
  /** The zones the recipient may be in (see zones.ts). */
  recipientTzs?: readonly string[];
  /** Skips quiet hours only, never consent or suppression: the emergency rule or the reply window. */
  quietHoursExempt?: boolean;
  exemption?: "emergency" | "reply_window";
}

export function evaluate(i: GateInput): Verdict {
  if (!i.hasRecipient) return { status: "blocked", reason: "no_recipient" };
  if (CONSENT_CHANNELS.has(i.channel) && !latestConsentGranted(i.consents)) return { status: "blocked", reason: "no_consent" };
  if (i.suppressed) return { status: "blocked", reason: "suppressed" };
  if (QUIET_CHANNELS.has(i.channel)) {
    const until = quietHoursEndInAll(i.now, i.recipientTzs?.length ? i.recipientTzs : [i.tz], i.quietStart, i.quietEnd);
    if (until !== undefined) {
      if (i.quietHoursExempt) return { status: "pending", exemption: i.exemption ?? "emergency" };
      return { status: "deferred", reason: "quiet_hours", deferUntil: until };
    }
  }
  return CLEAR;
}

// ---- the exemptions the gate's caller decides ---------------------------------------------------------------------------
/** Emergency replies inside quiet hours: only the first reply to a fresh request, and only for a tenant that designated it. */
export const EMERGENCY_STEP = "speed-to-lead:sms";
export const EMERGENCY_WINDOW_MS = 15 * 60_000;

/** The person chose "emergency" (as the service or the urgency), or the scoring marked it the most urgent (factor value 1). */
export function isEmergency(lead: { serviceInterest?: string | undefined; urgency?: string | undefined; urgencyFactorValue?: number | undefined }): boolean {
  return (lead.serviceInterest ?? "").toLowerCase() === "emergency" || (lead.urgency ?? "").toLowerCase() === "emergency" || lead.urgencyFactorValue === 1;
}

export function emergencyExempt(i: { approved: boolean; step: string; channel: Channel; receivedAt: number; now: number; emergency: boolean }): boolean {
  const age = i.now - i.receivedAt;
  return i.approved && i.step === EMERGENCY_STEP && i.channel === "sms" && age >= 0 && age <= EMERGENCY_WINDOW_MS && i.emergency;
}

/** True while `now` is within `minutes` after the lead's latest inbound text (never before it). */
export function replyWindowOpen(latestInbound: number | undefined, now: number, minutes: number): boolean {
  return latestInbound !== undefined && minutes > 0 && now - latestInbound >= 0 && now - latestInbound <= minutes * 60_000;
}
