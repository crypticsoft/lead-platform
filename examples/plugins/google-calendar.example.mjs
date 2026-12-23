import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineCalendar } from "@lead-platform/adapters";

// The calendar plugin contract, with Google Calendar as the outside calendar. Ported from lgas plugins/lgas-google-calendar.
// The engine owns the bookings, the slots and the double-booking guard; this file only creates and removes one event and
// lists what changed. Share each Google calendar with the service account's email ("Make changes to events").
//
//   booking:
//     adapter: google-calendar
//     config: { serviceAccount: ${GOOGLE_SERVICE_ACCOUNT_JSON} }   # the JSON itself, or a path to the key file
//     calendars:
//       main: { tenant: <uuid>, timezone: America/Phoenix, hours: { mon: ["08:00-17:00"] }, externalId: you@example.com }
//
// Events carry a deterministic id (so a retry cannot duplicate one) and the service as the title: no name or phone number
// leaves the engine.

const API = "https://www.googleapis.com/calendar/v3";
const SCOPE = "https://www.googleapis.com/auth/calendar.events";
const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
let cached;

function key(cfg) {
  const raw = String(cfg.serviceAccount ?? "");
  const text = raw.trimStart().startsWith("{") ? raw : readFileSync(raw, "utf8");
  const sa = JSON.parse(text);
  if (!sa.client_email || !sa.private_key) throw new Error("the service account has no client_email or private_key");
  return sa;
}

async function token(cfg, ctx) {
  if (cached && cached.exp > ctx.now() + 60_000) return cached.value;
  const sa = key(cfg);
  const iat = Math.floor(ctx.now() / 1000);
  const uri = sa.token_uri ?? "https://oauth2.googleapis.com/token";
  const head = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: sa.client_email, scope: SCOPE, aud: uri, iat, exp: iat + 3600 })}`;
  const assertion = `${head}.${createSign("RSA-SHA256").update(head).sign(sa.private_key, "base64url")}`;
  const res = await ctx.fetch(uri, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString() });
  if (res.status !== 200) throw new Error(`google_token_${res.status}`);
  const j = JSON.parse(await res.text());
  cached = { value: j.access_token, exp: ctx.now() + Number(j.expires_in ?? 3600) * 1000 };
  return cached.value;
}

const fail = (status, text) => ({ ok: false, retryable: status === 429 || status >= 500, error: `google_${status}${text ? `: ${text.slice(0, 120)}` : ""}` });
async function call(cfg, ctx, method, path, body) {
  const auth = await token(cfg, ctx);
  return ctx.fetch(`${API}${path}`, { method, headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : "" });
}
const cal = (id) => `/calendars/${encodeURIComponent(id)}`;

function parse(i) {
  const when = (p) => (p?.dateTime ? { t: p.dateTime } : p?.date ? { d: p.date } : {});
  const s = when(i.start), e = when(i.end);
  return { id: i.id, ...(i.etag ? { etag: i.etag } : {}), status: i.status ?? "confirmed", ...(s.t ? { start: s.t } : {}), ...(e.t ? { end: e.t } : {}), ...(s.d ? { startDate: s.d } : {}), ...(e.d ? { endDate: e.d } : {}), transparent: i.transparency === "transparent", ...(i.extendedProperties?.private?.lgasBookingId ? { bookingId: i.extendedProperties.private.lgasBookingId } : {}) };
}

export default defineCalendar({
  id: "google-calendar",
  facet: {
    adapterId: "google-calendar", kind: "calendar", title: "Google Calendar",
    needs: [{ id: "serviceAccount", summary: "Service-account key JSON (or a path to it)", secret: true }],
    scopes: [SCOPE], costMicroUsd: 0, dataSources: [],
    setup: [{ id: "share", summary: "Share the calendar with the service account's email (make changes to events)" }],
    probes: [],
  },
  validate: (cfg) => { try { key(cfg); return []; } catch (e) { return [`serviceAccount: ${e.message}`]; } },
  async upsertEvent(externalId, ev, ctx, cfg) {
    try {
      const body = { id: ev.eventId, status: "confirmed", summary: ev.summary, description: ev.description, start: { dateTime: ev.start }, end: { dateTime: ev.end }, extendedProperties: { private: { lgasBookingId: ev.bookingId } } };
      let res = await call(cfg, ctx, "POST", `${cal(externalId)}/events`, body);
      if (res.status === 409) res = await call(cfg, ctx, "PUT", `${cal(externalId)}/events/${ev.eventId}`, body); // the id exists: overwrite it
      return res.status === 200 || res.status === 201 ? { ok: true } : fail(res.status, await res.text());
    } catch (e) { return { ok: false, retryable: true, error: e.message }; }
  },
  async deleteEvent(externalId, eventId, ctx, cfg) {
    try {
      const res = await call(cfg, ctx, "DELETE", `${cal(externalId)}/events/${eventId}`);
      return [200, 204, 404, 410].includes(res.status) ? { ok: true } : fail(res.status, await res.text());
    } catch (e) { return { ok: false, retryable: true, error: e.message }; }
  },
  async listChanges(externalId, syncToken, ctx, cfg) {
    try {
      const events = [];
      let page;
      for (;;) {
        const q = new URLSearchParams({ singleEvents: "true", maxResults: "250", showDeleted: "true" });
        if (syncToken) q.set("syncToken", syncToken);
        if (page) q.set("pageToken", page);
        const res = await call(cfg, ctx, "GET", `${cal(externalId)}/events?${q}`);
        if (res.status === 410) return { ok: false, retryable: false, expired: true, error: "google_410: sync token expired" };
        if (res.status !== 200) return fail(res.status, await res.text());
        const j = JSON.parse(await res.text());
        events.push(...(j.items ?? []).map(parse));
        page = j.nextPageToken;
        if (!page) return { ok: true, events, nextToken: j.nextSyncToken };
      }
    } catch (e) { return { ok: false, retryable: true, error: e.message }; }
  },
});
