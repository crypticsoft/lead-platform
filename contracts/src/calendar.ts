import { z } from "zod";
import type { DeliverCtx } from "./adapter.js";
import type { Facet } from "./facet.js";

/**
 * The external calendar contract (ported from lgas `calendar/provider.py`). Bookings always live in the engine's
 * database; a calendar adapter keeps a second copy outside (events created and removed as bookings come and go) and
 * reports the outside calendar's changes as busy time. Every call happens outside a database transaction. An adapter
 * never throws for a provider error: it returns a result, and the engine retries or parks.
 */
export interface CalendarEvent {
  /** Deterministic from the booking (lowercase letters and digits), so a retried create cannot duplicate the event. */
  eventId: string;
  bookingId: string;
  start: string; // ISO UTC
  end: string;
  /** The service only: no customer name, phone or address leaves the engine. */
  summary: string;
  description: string;
}

/** One event as the outside calendar reports it. */
export interface ExternalEvent {
  id: string;
  etag?: string;
  status: "confirmed" | "tentative" | "cancelled";
  start?: string; // timed events, ISO
  end?: string;
  startDate?: string; // all-day events, YYYY-MM-DD (endDate exclusive)
  endDate?: string;
  /** "Show as free": not busy time. */
  transparent?: boolean;
  /** Set on events the engine created: the booking id. */
  bookingId?: string;
}

export type CalendarResult = { ok: true } | { ok: false; retryable: boolean; error: string };
export type ChangesResult = { ok: true; events: ExternalEvent[]; nextToken: string } | { ok: false; retryable: boolean; error: string; /** The change token is no longer valid: the engine lists everything. */ expired?: boolean };

export interface CalendarAdapter<Cfg = unknown> {
  id: string;
  facet: Facet;
  validate?(cfg: Cfg): string[];
  /** Create the event, or overwrite it when the id exists. */
  upsertEvent(externalId: string, ev: CalendarEvent, ctx: DeliverCtx, cfg: Cfg): Promise<CalendarResult>;
  /** Remove the event (a cancelled or moved booking). Already gone is success. */
  deleteEvent(externalId: string, eventId: string, ctx: DeliverCtx, cfg: Cfg): Promise<CalendarResult>;
  /** Every event changed since `syncToken` (deleted ones as `cancelled`), or every live event without one, and the next token. */
  listChanges(externalId: string, syncToken: string | null, ctx: DeliverCtx, cfg: Cfg): Promise<ChangesResult>;
}

/** The event id for a booking: stable, and valid for every provider (lowercase letters and digits). */
export const eventIdFor = (bookingId: string): string => `lgas${bookingId.replace(/-/g, "")}`;

const KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WINDOW = /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/;

export const BookingServiceSchema = z.object({
  /** How long the job takes; the calendar's `durationMinutes` when unset. */
  durationMinutes: z.number().int().min(5).max(1440).optional(),
  /** This service's own lead time. It can only tighten the calendar's (larger notice, smaller horizon). */
  minNoticeMinutes: z.number().int().min(0).max(10080).optional(),
  horizonDays: z.number().int().min(1).max(90).optional(),
  /** The days it is offered (0 = Monday ... 6 = Sunday); only the calendar's windows on those days are used. */
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).optional(),
  /** `book`: an agent may book it. The others are dispatched, called back, or not offered: an agent hands off instead. */
  mode: z.enum(["book", "emergency_dispatch", "callback_request", "unavailable"]).default("book"),
});

export const BookingCalendarSchema = z.object({
  tenant: z.uuid(),
  /** IANA zone the hours are in. */
  timezone: z.string().min(1),
  /** Opening windows per weekday, `"08:00-12:00"`. Several a day are allowed (a lunch break is two windows). */
  hours: z.partialRecord(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]), z.array(z.string().regex(WINDOW, "use HH:MM-HH:MM"))).default({}),
  slotStepMinutes: z.number().int().min(5).max(480).default(30),
  durationMinutes: z.number().int().min(5).max(1440).default(60),
  bufferBeforeMinutes: z.number().int().min(0).max(480).default(0),
  bufferAfterMinutes: z.number().int().min(0).max(480).default(0),
  minNoticeMinutes: z.number().int().min(0).max(10080).default(60),
  horizonDays: z.number().int().min(1).max(365).default(14),
  active: z.boolean().default(true),
  services: z.record(z.string().regex(KEY), BookingServiceSchema).default({}),
  /** The id of this calendar at the calendar adapter's service (a Google calendar id). Without it bookings stay in the engine only. */
  externalId: z.string().min(1).optional(),
  /**
   * A new booking also records the lead's `booked` outcome, which the conversion uploaders send to ad platforms.
   * Cancelling the visit does not take it back.
   */
  recordOutcome: z.boolean().default(false),
});
export type BookingCalendar = z.infer<typeof BookingCalendarSchema>;

/** Engine mode: bookable calendars, slots and bookings, and the optional sync with an outside calendar. */
export const BookingConfigSchema = z.object({
  /** A calendar adapter id (a plugin such as `google-calendar`). Unset: bookings live in the engine only. */
  adapter: z.string().optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  /** How often a calendar with an `externalId` pulls the outside calendar's busy time. 0 turns the schedule off (`POST .../sync` still works). */
  syncMinutes: z.number().int().min(0).max(1440).default(15),
  calendars: z.record(z.string().regex(KEY), BookingCalendarSchema).default({}),
});
export type BookingConfig = z.infer<typeof BookingConfigSchema>;

export type BookingStatus = "booked" | "cancelled" | "rescheduled";
/** A booking as the API shows it. */
export interface Booking {
  id: string;
  leadId: string;
  calendarId: string;
  service: string;
  start: string;
  end: string;
  timezone: string;
  status: BookingStatus;
  cancelReason: string | null;
  rescheduledTo: string | null;
  rescheduledFrom: string | null;
  /** `pending`, `synced` or `failed`; null without an outside calendar. */
  sync: "pending" | "synced" | "failed" | null;
  createdAt: string;
}
