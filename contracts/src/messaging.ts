import type { DeliverCtx } from "./adapter.js";
import type { Facet } from "./facet.js";

/**
 * The messaging contract: how a text, email or call step leaves the system, and how a reply comes back in.
 * The engine decides whether a step may go (consent, suppression, quiet hours, once per step) and when; a messaging
 * adapter only sends one notification and reports what happened. Ported from lgas `notifiers/base.py` (send) and
 * `telephony/__init__.py` (inbound SMS).
 */
export type Channel = "sms" | "email" | "call";

/** The person's details for the provider only. PII: an adapter passes them to its provider and nowhere else. */
export interface Contact {
  firstName?: string;
  phone?: string;
  email?: string;
  /** Emails only: the signed one-click unsubscribe link. */
  unsubscribeUrl?: string;
}

export interface Notification {
  /** Template key, e.g. "speed-to-lead-sms". The engine renders `text` from config templates when it can. */
  template: string;
  /** The text to send (sms) or the body (email), rendered by the engine, or written by an agent or a person. */
  text?: string;
  channel: Channel;
  /** The lead id: stable, not PII. */
  recipient: string;
  tenantId: string;
  data: Record<string, unknown>;
  /** sha256(tenant|lead|step). The provider must send at most once per key. */
  idempotencyKey: string;
  contact: Contact;
  /** The sending number or address, from config. */
  from?: string;
}

export type Delivery =
  | { status: "sent"; providerMessageId?: string }
  /** `retryable`: a timeout or rate limit. Not retryable: a bad recipient. `error` is a short code, no secrets or content. */
  | { status: "failed"; retryable: boolean; error: string };

/** An inbound text, as the carrier reports it. */
export interface InboundSms {
  messageId: string;
  to: string;
  from: string;
  body: string;
}

/** The raw webhook request, so an adapter can verify the carrier's signature over exactly what was sent. */
export interface InboundRequest {
  /** The URL the carrier called (and signed), already corrected for any proxy. */
  url: string;
  headers: Record<string, string>;
  rawBody: string;
}

/** A carrier's webhook for inbound texts. Pure: the engine owns the database and the decision. */
export interface SmsReceiver {
  /** The request's form once it is proven to come from the carrier; undefined fails closed (401). */
  verify(req: InboundRequest, secret: string): Record<string, string> | undefined;
  /** Throws an Error with a short message when a required field is missing (400). */
  parse(form: Record<string, string>): InboundSms;
  /** The carrier's response body for the engine's decision: `text` is the reply, or none for an acknowledgement. */
  reply(text: string | null): { contentType: string; body: string };
}

export interface MessagingAdapter<Cfg = unknown> {
  id: string; // the `adapter` in config: "log", "twilio", ...
  facet: Facet;
  channels: Channel[];
  validate?(cfg: Cfg): string[];
  /** One provider call keyed by `n.idempotencyKey`. Must not throw for provider errors; return a Delivery. */
  send(n: Notification, ctx: DeliverCtx, cfg: Cfg): Promise<Delivery>;
  /** Present when the carrier can post inbound texts (STOP, START, HELP and replies). */
  inbound?: SmsReceiver;
}

/** Contact details made safe to print: phone "…0142", email "m…@example.com", name "P…", a link's host only. */
export function maskContact(c: Contact): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(c)) {
    if (v === undefined || v === null || v === "") continue;
    const s = String(v);
    if (k === "phone") {
      const d = s.replace(/\D/g, "");
      out[k] = d.length > 4 ? `…${d.slice(-4)}` : "…";
    } else if (k === "email" && s.includes("@")) {
      const i = s.lastIndexOf("@");
      out[k] = `${s.slice(0, Math.min(1, i))}…@${s.slice(i + 1)}`;
    } else if (k === "unsubscribeUrl") {
      const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)/i.exec(s);
      out[k] = m ? `${m[1]}${m[2]}/…` : "…";
    } else out[k] = `${s.slice(0, 1)}…`;
  }
  return out;
}

export type MessagingFacet = Facet;
