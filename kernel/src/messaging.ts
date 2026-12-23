/**
 * Pure helpers around one message step: inbound keywords, the texts the engine answers with, stable idempotency key
 * parts and error scrubbing. Ported from lgas `engagement/store.py`, `api/engagement.py` and `notifiers/send.py`.
 */
import type { Channel } from "@lead-platform/contracts";
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

export const STOP_WORDS: ReadonlySet<string> = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
export const HELP_WORDS: ReadonlySet<string> = new Set(["HELP", "INFO"]);
/** Re-opt-in after STOP. */
export const START_WORDS: ReadonlySet<string> = new Set(["START", "UNSTOP"]);

export type InboundKind = "stop" | "help" | "start" | "reply";

/** The whole message, any case, decides: "please stop" is a reply, "STOP" is an opt-out. */
export function classifyInbound(body: string): InboundKind {
  const w = body.trim().toUpperCase();
  return STOP_WORDS.has(w) ? "stop" : HELP_WORDS.has(w) ? "help" : START_WORDS.has(w) ? "start" : "reply";
}

/** The HELP reply: who is texting, how to reach them (the number the person texted), cost and how to stop. */
export function helpText(business: string, number: string): string {
  const d = number.replace(/\D/g, "");
  const shown = d.length === 11 && d.startsWith("1") ? `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}` : number;
  return `${business}: texts about your service request. For help reply here or call ${shown}. Msg & data rates may apply. Reply STOP to opt out.`;
}

/** The START/UNSTOP confirmation: who, what, cost, and how to stop again. */
export function startText(business: string): string {
  return `${business}: you are resubscribed to texts about your service request. Msg & data rates may apply. Reply HELP for help, STOP to opt out.`;
}

const EMAIL = /@/;
const TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PHONE = /\+?\d[\d\s().-]{8,}\d/;

/**
 * The text an idempotency key is hashed from: stable ids joined by "|". No timestamps (a retry would make a new key)
 * and no email or phone (keys end up in logs and provider dashboards); the offending part is never echoed. The
 * engine hashes the result (sha256), since the kernel does no I/O.
 */
export function stableKeyParts(...parts: string[]): string {
  for (const p of parts) if (!p || EMAIL.test(p) || TIMESTAMP.test(p) || PHONE.test(p.replace(UUID, ""))) throw new Error("idempotency key part is not a stable id");
  return parts.join("|");
}

export const ERROR_MESSAGE_MAX = 300;
/** Remove every contact value from an error text before it is recorded, then cap its length. */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...secrets].filter((x) => x && x.length >= 3).sort((a, b) => b.length - a.length)) out = out.split(s).join("[redacted]");
  return out.slice(0, ERROR_MESSAGE_MAX);
}

/** Which channels a campaign consent covers: explicit `channels`, else by purpose. "contact" and "marketing" cover none. */
export function consentChannels(c: { purpose: string; channels?: readonly Channel[] | undefined }): Channel[] {
  if (c.channels?.length) return [...c.channels];
  return c.purpose === "sms" ? ["sms"] : c.purpose === "call" ? ["call"] : [];
}

/** `{{name}}` placeholders from data; a missing key renders empty. */
export function renderTemplate(tpl: string, data: Record<string, unknown>): string {
  return tpl.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => {
    const v = k.split(".").reduce<unknown>((o, p) => (o && typeof o === "object" ? (o as Record<string, unknown>)[p] : undefined), data);
    return v === undefined || v === null ? "" : String(v);
  });
}

/** E.164, or undefined. A well-formed international number is kept even where libphonenumber knows no such range (test and fictional numbers). */
export function normalizePhone(raw: string | null | undefined, country: string = "US"): string | undefined {
  const t = (raw ?? "").trim();
  if (!t) return undefined;
  const p = parsePhoneNumberFromString(t, country as CountryCode);
  if (p?.isValid()) return p.number;
  const digits = t.replace(/[^\d+]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(digits)) return digits;
  const bare = digits.replace(/^\+/, "");
  if (country === "US" && /^1?[2-9]\d{9}$/.test(bare)) return `+1${bare.slice(-10)}`;
  return undefined;
}

export const normalizeEmail = (raw: string | null | undefined): string | undefined => {
  const e = (raw ?? "").trim().toLowerCase();
  return e.includes("@") ? e : undefined;
};
