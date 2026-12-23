import type { CalendarAdapter } from "./calendar.js";
import type { CheckResult, LookupCheck } from "./campaign.js";
import type { Facet } from "./facet.js";
import type { LeadExport } from "./lead-export.js";
import type { MessagingAdapter } from "./messaging.js";
import type { Outcome } from "./outcome.js";

/**
 * The adapter contracts. An agent adds an integration by exporting one of these from a plugin file; the engine
 * only ever sees these shapes. Signing, retries, ordering and rate limits are the engine's job, not the adapter's.
 */

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface DeliverCtx {
  /** Stable per (lead, destination, event): the provider can drop a repeat. */
  idempotencyKey: string;
  fetch: FetchLike;
  now(): number;
  timeoutMs?: number;
  /** Aborts when the delivery timeout passes. */
  signal?: AbortSignal;
}

/** Result of one adapter probe, run by `doctor`. Never contains a secret. */
export interface ProbeResult {
  green: boolean;
  detail?: string;
}
export type Probe<Cfg> = (cfg: Cfg, ctx: Pick<DeliverCtx, "fetch" | "now">) => Promise<ProbeResult>;

/** A person asked not to be contacted (or took that back), told to a destination that was sent their lead. */
export interface Suppression {
  action: "created" | "lifted";
  channel: "sms" | "email";
  reason: string;
  /** The phone (E.164) or email this covers. Absent only when the lead record is gone. */
  address?: string;
  /** That person's leads which this destination was sent. */
  leadIds: string[];
}

export const CONVERSION_KINDS = ["qualified", "booked", "won", "paid"] as const;
export type ConversionKind = (typeof CONVERSION_KINDS)[number];
export const CLICK_IDS = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid", "ttclid", "li_fat_id"] as const;

/** One result told back to an ad platform, so it can bid for leads like this one. */
export interface Conversion {
  /** Stable per (lead, kind): the platform can drop a repeat. */
  eventId: string;
  kind: ConversionKind;
  /** The platform's conversion action, from `actions` in the config. */
  action: string;
  at: string;
  receivedAt: string;
  valueCents?: number;
  currency: string;
  clickIds: Partial<Record<(typeof CLICK_IDS)[number], string>>;
  /** When the ad was clicked, if the form captured it. */
  clickAt?: string;
  /** Lowercase hex sha256 of the trimmed, lowercased email. */
  emailSha256?: string;
  /** Lowercase hex sha256 of the E.164 number, `+` included. */
  phoneSha256?: string;
  /** The same number as digits only, no `+` (what Meta hashes). */
  phoneDigitsSha256?: string;
}

/** One ad platform's conversion upload. Same delivery rules as a destination: one call, never a throw for provider errors. */
export interface ConversionAdapter<Cfg = unknown> {
  id: string;
  facet: Facet;
  /** What it can match a person by; a conversion with none of these is skipped, not sent. */
  identifiers: readonly ((typeof CLICK_IDS)[number] | "email" | "phone")[];
  validate?(cfg: Cfg): string[];
  upload(c: Conversion, ctx: DeliverCtx, cfg: Cfg): Promise<Outcome>;
  probes?: Record<string, Probe<Cfg>>;
}

/** One outbound integration: a CRM, a chat, a webhook, an ad platform. */
export interface DestinationAdapter<Cfg = unknown, Payload = unknown> {
  id: string; // the `kind` in config: "webhook", "hubspot", ...
  facet: Facet; // needs, setup steps, probes, scopes, cost
  /** Problems with a configuration; empty means valid. Called at boot and by `doctor`. */
  validate?(cfg: Cfg): string[];
  /** Pure: canonical lead -> provider payload. */
  map(lead: LeadExport, cfg: Cfg): Payload;
  /** One HTTP call keyed by `ctx.idempotencyKey`. Must not throw for provider errors; return an Outcome. */
  deliver(payload: Payload, ctx: DeliverCtx, cfg: Cfg): Promise<Outcome>;
  /**
   * Stop (or resume) contacting a person in the destination's own system. Same rules as `deliver`. A destination
   * without it is not told.
   */
  suppress?(s: Suppression, ctx: DeliverCtx, cfg: Cfg): Promise<Outcome>;
  /** Delete a lead this destination was sent, after the person asked. Same rules as `deliver`. */
  erase?(e: { leadId: string }, ctx: DeliverCtx, cfg: Cfg): Promise<Outcome>;
  /** Implementations for the facet's probe ids. Read probes run by default; write probes need `doctor --write`. */
  probes?: Record<string, Probe<Cfg>>;
}

/** What a source adapter produces before the campaign's field mapping, validation and scoring. */
export interface CanonicalInput {
  fields: Record<string, unknown>;
  consents: { channel?: unknown; disclosureVersion?: unknown; pageUrl?: unknown }[];
  attribution: Record<string, unknown>;
  correlationId?: string;
}

export interface HmacDefaults {
  header: string;
  algorithm: "sha256" | "sha1";
  encoding: "hex" | "base64";
  prefix: string;
}

/** One inbound integration: turns a vendor's payload into canonical input. Pure. */
export interface SourceAdapter {
  id: string; // the `preset` in config
  facet: Facet;
  hmacDefaults?: HmacDefaults;
  /** The body field that carries a shared key, for vendors that cannot set headers (Google Ads). */
  bodyKeyField?: string;
  /** A plain object that config `mapping` paths are read from. */
  flatten(body: unknown): Record<string, unknown>;
  /** The conversion used when no mapping is configured. */
  toCanonical(body: unknown): CanonicalInput;
}

/** A read-only question about one value: does this domain take mail, what kind of line is this number. */
export interface LookupAdapter<Cfg = unknown> {
  id: string;
  facet: Facet;
  /** The checks this adapter answers. */
  checks: readonly LookupCheck[];
  validate?(cfg: Cfg): string[];
  /**
   * `value` is the email domain for `email_mx` and `email_disposable`, the E.164 number for `phone_line_type`.
   * Answer `unknown` when unsure; a throw or a timeout is recorded as `unknown` too.
   */
  lookup(check: LookupCheck, value: string, ctx: Pick<DeliverCtx, "fetch" | "now" | "signal">, cfg: Cfg): Promise<CheckResult["result"]>;
}

/** One thing the reply agent's model may do. The rules live in `run`, not in the model. */
export interface AgentTool {
  name: string;
  description: string;
  /** JSON Schema of the input object. */
  inputSchema: Record<string, unknown>;
  run(input: unknown): Promise<unknown>;
}

export interface AgentRequest {
  system: string;
  /** The one user message: facts and the thread. */
  prompt: string;
  tools: AgentTool[];
  /** The most model turns to take. */
  maxSteps: number;
}

export interface AgentAnswer {
  /** The model's final text, or null if it never gave one. */
  text: string | null;
  stepsExhausted?: boolean;
}

/**
 * The model behind the SMS reply agent: run the tool loop with your provider and return the final text. Throw when the
 * provider fails (the engine retries the whole run). What gets texted is decided by the engine, never by this.
 */
export interface AgentAdapter<Cfg = unknown> {
  id: string;
  facet: Facet;
  validate?(cfg: Cfg): string[];
  respond(req: AgentRequest, ctx: Pick<DeliverCtx, "fetch" | "now" | "signal">, cfg: Cfg): Promise<AgentAnswer>;
}

/** What a plugin file may export (default export, or an array of these). */
export type AdapterDefinition =
  | ({ type: "destination" } & 
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    DestinationAdapter<any, any>)
  | ({ type: "source" } & SourceAdapter)
  | ({ type: "conversion" } &
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ConversionAdapter<any>)
  | ({ type: "messaging" } &
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    MessagingAdapter<any>)
  | ({ type: "calendar" } &
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    CalendarAdapter<any>)
  | ({ type: "lookup" } &
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    LookupAdapter<any>)
  | ({ type: "agent" } &
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    AgentAdapter<any>);
