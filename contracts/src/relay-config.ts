import { z } from "zod";
import { CONVERSION_KINDS } from "./adapter.js";
import { BookingConfigSchema } from "./calendar.js";
import { EngagementConfigSchema } from "./engagement.js";
import { LOOKUP_CHECKS } from "./campaign.js";

/**
 * The one configuration format (YAML) for relay mode: one container, one file. Secrets are `${VAR}` references
 * resolved before parsing. `doctor` and the engine validate against the same schema.
 */
const name = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/, "names are lowercase letters, digits, - and _");
const duration = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+(ms|s|m|h|d)$/)]);

export const SourceConfigSchema = z.object({
  /** Which source adapter reads the payload. `generic` is a flat form post; `canonical` is the platform's own JSON. */
  preset: z.string().default("generic"),
  campaign: z.string(),
  /** canonical target -> path in the flattened payload; targets are campaign field keys, `attribution.<key>` or `correlationId`. */
  mapping: z.record(z.string(), z.string()).optional(),
  /** Imported lists and purchased data can never create consent. */
  consentEligible: z.boolean().default(true),
  auth: z
    .object({
      apiKey: z.union([z.string().min(16), z.array(z.string().min(16))]).optional(),
      hmac: z.object({ secret: z.string().min(16), header: z.string().optional(), algorithm: z.enum(["sha256", "sha1"]).optional(), encoding: z.enum(["hex", "base64"]).optional(), prefix: z.string().optional() }).optional(),
      bodyKey: z.object({ value: z.string().min(16), field: z.string().optional() }).optional(),
      turnstile: z.object({ secret: z.string().min(1) }).optional(),
    })
    .refine((a) => a.apiKey !== undefined || a.hmac || a.bodyKey || a.turnstile, { message: "a source needs at least one auth method; none would make it public" }),
  rateLimit: z.object({ perMinute: z.number().int().positive() }).optional(),
  /** Engine mode: the tenant (uuid) this source writes to. Required when `database` is set. */
  tenant: z.uuid().optional(),
});

export const DestinationConfigSchema = z
  .object({
    /** The adapter that delivers. Defaults to the generic signed `webhook`, so a plain URL (and optional secret) is enough. */
    kind: z.string().default("webhook"),
    /** `sync`: delivered before the response, the caller's retry is the durability. `async`: queued (and spooled). */
    mode: z.enum(["sync", "async"]).default("async"),
    /** Skip this destination for leads without recorded consent for the channel. */
    requiresConsent: z.string().optional(),
    /** `false`: do not tell this destination about opt-outs, though its adapter could. */
    suppressions: z.boolean().default(true),
    /** `false`: do not tell this destination about erasures; a person deletes there. */
    erasures: z.boolean().default(true),
  })
  .passthrough();

const hhmm = z.string().regex(/^\d{1,2}:\d{2}$/, "use HH:MM");

/** One tenant's messaging rules: where it is, when texts may not go, and who is texting. */
export const TenantMessagingSchema = z.object({
  /** Who is texting; used in HELP and START replies. */
  business: z.string().min(1).default("Our team"),
  /** The fallback zone for quiet hours when the recipient's ZIP and area code are unknown. IANA name. */
  timezone: z.string().min(1).default("UTC"),
  quietHours: z.object({ start: hhmm.default("20:00"), end: hhmm.default("08:00") }).default({ start: "20:00", end: "08:00" }),
  /** Extra ZIP -> IANA zone entries for this tenant's service area; consulted before the built-in table. */
  serviceAreaZones: z.record(z.string(), z.string()).default({}),
  /** An emergency's first speed-to-lead text may go inside quiet hours only when someone designated it, by name. */
  emergencyExemption: z.object({ approvedBy: z.string().min(1) }).optional(),
  /** After the person texts, replies may go inside quiet hours for this long. 0 turns it off. */
  replyWindowMinutes: z.number().int().min(0).default(30),
});

/** Engine mode: sending texts and emails through the send gate. */
export const MessagingConfigSchema = z.object({
  /** A messaging adapter id: `log` (built in), or a plugin such as `twilio`. Its own settings go under `config`. */
  adapter: z.string().default("log"),
  config: z.record(z.string(), z.unknown()).default({}),
  /** The sending number or address. */
  from: z.string().optional(),
  /** The carrier's signing secret for inbound webhooks (e.g. `${TWILIO_AUTH_TOKEN}`). No secret: the inbound route refuses everything. */
  webhookSecret: z.string().optional(),
  /** The public origin carriers and email clients call, for signature checks and unsubscribe links behind a proxy. */
  publicBaseUrl: z.string().url().optional(),
  /** Signs unsubscribe links. Unset: no email is sent (no email without a way out). */
  unsubscribeSecret: z.string().min(16).optional(),
  /** The numbers texted -> the tenant they belong to. An inbound text to any other number is acknowledged and ignored. */
  numbers: z.record(z.string(), z.uuid()).default({}),
  /** Template key -> text with `{{placeholders}}`. Data: firstName, business, and whatever the step carries. */
  templates: z.record(z.string(), z.string()).default({}),
  /** Text a new lead at once when the campaign routes it to one of these destination ids. */
  speedToLead: z.object({ routes: z.array(z.string()).min(1).default(["auto_dispatch"]), template: z.string().min(1) }).optional(),
  tenants: z.record(z.uuid(), TenantMessagingSchema).default({}),
});
export type MessagingConfig = z.infer<typeof MessagingConfigSchema>;
export type TenantMessaging = z.infer<typeof TenantMessagingSchema>;

const uploaderSchema = z.object({
  /** A conversion adapter id: `log` (built in) or a plugin. */
  kind: z.string(),
  /** Which results to send, each to the platform's own conversion action. A kind left out is never sent. */
  actions: z.partialRecord(z.enum(CONVERSION_KINDS), z.string().min(1)),
  /** A result later than this after the lead arrived is not sent: the platform would refuse it. */
  windowDays: z.number().int().min(1).max(365).default(90),
  /** Send only for leads with this consent recorded. */
  requiresConsent: z.string().optional(),
  config: z.record(z.string(), z.unknown()).default({}),
});

/** Engine mode: tell ad platforms which leads were good. */
export const ConversionsConfigSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).default("USD"),
  uploaders: z.record(name, uploaderSchema),
});

/** Engine mode: how results come back in. */
/** Web chat for the person who just submitted a form, answered by the configured agent. */
export const ChatConfigSchema = z.strictObject({
  secret: z.string().min(16),
  /** Sources whose intake answer carries a chat token. */
  sources: z.array(z.string()).min(1),
  ttl: z.string().default("24h"),
  maxMessages: z.number().int().min(1).max(100).default(30),
});

export const OutcomesConfigSchema = z.object({
  /** `POST /v1/outcomes/<name>`: a CRM webhook (JSON) or a CSV file. */
  sources: z.record(name, z.object({
    tenant: z.uuid(),
    auth: z.object({
      apiKey: z.union([z.string().min(16), z.array(z.string().min(16))]).optional(),
      hmac: z.object({ secret: z.string().min(16), header: z.string().optional(), algorithm: z.enum(["sha256", "sha1"]).optional(), encoding: z.enum(["hex", "base64"]).optional(), prefix: z.string().optional() }).optional(),
    }).refine((a) => a.apiKey !== undefined || a.hmac, { message: "an outcome source needs apiKey or hmac" }),
    /** Where each value is, as a dot path in a row. Defaults: lead, externalId, phone, email, kind, value, at. */
    mapping: z.partialRecord(z.enum(["lead", "externalId", "phone", "email", "kind", "value", "at"]), z.string()).default({}),
    /** Their stage name (any case) -> ours. */
    kinds: z.record(z.string(), z.enum(["booked", "won", "lost", "paid"])).default({}),
    /** The destination whose record ids `externalId` holds. */
    destination: z.string().optional(),
  })).default({}),
  /** People who may text a result ("won 4500 L-3c4d9e1f") to the tenant's number: their phone -> tenant. */
  ownerPhones: z.record(z.string().regex(/^\+\d{8,15}$/, "use E.164, like +15125550100"), z.uuid()).default({}),
});

export const RelayConfigSchema = z
  .object({
    /** Engine mode: erase leads this many days old. `tenants` overrides `days`; neither means keep. */
    retention: z.object({ days: z.number().int().min(1).optional(), tenants: z.record(z.uuid(), z.number().int().min(1)).default({}) }).optional(),
    server: z
      .object({
        port: z.number().int().min(0).max(65535).default(8080),
        host: z.string().default("0.0.0.0"),
        adminKey: z.string().min(16).optional(),
        /** The key an AI agent uses (MCP, actions): redacted reads, no deciding, text and other approval-needing calls refused. The admin key is the operator's. */
        agentKey: z.string().min(16).optional(),
        hashSalt: z.string().min(16),
        corsOrigins: z.array(z.string()).default([]),
        trustProxyHeader: z.string().optional(),
        maxBodyBytes: z.number().int().positive().default(262_144),
        defaultCountry: z.string().length(2).default("US"),
        rateLimit: z.object({ perMinute: z.number().int().positive() }).default({ perMinute: 60 }),
      })
      .default({ port: 8080, host: "0.0.0.0", hashSalt: "" } as never),
    dedupe: z.object({ window: duration.default("1h") }).default({ window: "1h" }),
    delivery: z
      .object({
        timeout: duration.default("10s"),
        maxAttempts: z.number().int().min(1).default(8),
        /** First retry delay; doubles each attempt up to 6h, with jitter. */
        retryBase: duration.default("30s"),
        syncAttempts: z.number().int().min(1).default(2),
        concurrency: z.number().int().min(1).default(8),
        maxQueue: z.number().int().min(1).default(10_000),
        drainTimeout: duration.default("8s"),
      })
      .default({ timeout: "10s", retryBase: "30s", maxAttempts: 8, syncAttempts: 2, concurrency: 8, maxQueue: 10_000, drainTimeout: "8s" }),
    spool: z.object({ path: z.string() }).optional(),
    /** Engine mode. A Postgres URL, or `pglite://memory` / `pglite://./dir` for an in-process database with nothing to install. */
    database: z.object({ url: z.string().min(1) }).optional(),
    /** Paths to campaign config files (JSON or YAML). */
    campaigns: z.array(z.string()).min(1),
    /** Directory of plugin files exporting adapters; agents add integrations here. */
    plugins: z.string().optional(),
    sources: z.record(name, SourceConfigSchema),
    destinations: z.record(name, DestinationConfigSchema).default({}),
    /** Campaign destination id -> engine destination names. Leads routed to an id with no entry are accepted and delivered nowhere. */
    routes: z.record(z.string(), z.array(z.string())).default({}),
    messaging: MessagingConfigSchema.optional(),
    conversions: ConversionsConfigSchema.optional(),
    outcomes: OutcomesConfigSchema.optional(),
    chat: ChatConfigSchema.optional(),
    engagement: EngagementConfigSchema.optional(),
    booking: BookingConfigSchema.optional(),
    /**
     * The SMS reply agent: an `agent` plugin that answers inbound texts. Unset: texts wait for a person. It books through
     * `booking` and hands off through `engagement`, so it needs both. `timeout` bounds one whole run (the job lease is 60s).
     */
    agent: z.object({ adapter: z.string(), config: z.record(z.string(), z.unknown()).default({}), timeout: z.string().regex(/^([1-9]|[1-4]\d|50)s$/, "1s to 50s").default("45s") }).optional(),
    /** Declared check -> the lookup adapter that answers it. Past `timeout` the result is `unknown` and intake goes on. */
    lookups: z.partialRecord(z.enum(LOOKUP_CHECKS), z.object({ adapter: z.string(), config: z.record(z.string(), z.unknown()).default({}), timeout: duration.default("2s") })).default({}),
  })
  .superRefine((c, ctx) => {
    if (c.messaging && !c.database) ctx.addIssue({ code: "custom", message: "`messaging` needs engine mode (`database`): consent, suppression and once-per-step live in Postgres", path: ["messaging"] });
    if (c.engagement && !c.database) ctx.addIssue({ code: "custom", message: "`engagement` needs engine mode (`database`): tasks, hand-offs and sequences live in Postgres", path: ["engagement"] });
    if (c.engagement && c.engagement.sequences.length + (c.engagement.sequenceDir ? 1 : 0) > 0 && !c.messaging) ctx.addIssue({ code: "custom", message: "sequences send messages: configure `messaging`", path: ["engagement", "sequences"] });
    if (c.chat && !(c.database && c.agent)) ctx.addIssue({ code: "custom", message: "`chat` needs engine mode (`database`) and an `agent`: it answers with the same agent as SMS", path: ["chat"] });
    for (const k of ["conversions", "outcomes"] as const) if (c[k] && !c.database) ctx.addIssue({ code: "custom", message: `\`${k}\` needs engine mode (\`database\`): results are recorded against stored leads`, path: [k] });
    for (const [n, s] of Object.entries(c.outcomes?.sources ?? {})) if (s.destination && !(s.destination in c.destinations)) ctx.addIssue({ code: "custom", message: `unknown destination "${s.destination}"`, path: ["outcomes", "sources", n, "destination"] });
    if (c.retention && !c.database) ctx.addIssue({ code: "custom", message: "`retention` needs engine mode (`database`): relay mode keeps no leads", path: ["retention"] });
    if (c.booking && !c.database) ctx.addIssue({ code: "custom", message: "`booking` needs engine mode (`database`): bookings and the double-booking guard live in Postgres", path: ["booking"] });
    for (const [id, cal] of Object.entries(c.booking?.calendars ?? {})) {
      for (const [day, wins] of Object.entries(cal.hours)) for (const w of wins) { const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(w)!; const o = Number(m[1]) * 60 + Number(m[2]); const e = Number(m[3]) * 60 + Number(m[4]); if (o >= e || e > 1440 || Number(m[2]) > 59 || Number(m[4]) > 59) ctx.addIssue({ code: "custom", message: `window "${w}" must open before it closes, within one day`, path: ["booking", "calendars", id, "hours", day] }); }
      if (cal.externalId && !c.booking?.adapter) ctx.addIssue({ code: "custom", message: "externalId needs a calendar adapter (`booking.adapter`)", path: ["booking", "calendars", id, "externalId"] });
    }
    if (c.agent && !(c.messaging && c.engagement && c.booking)) ctx.addIssue({ code: "custom", message: "`agent` answers texts, books visits and hands off: configure `messaging`, `engagement` and `booking`", path: ["agent"] });
    if (c.messaging?.speedToLead && !(c.messaging.speedToLead.template in c.messaging.templates)) ctx.addIssue({ code: "custom", message: `unknown template "${c.messaging.speedToLead.template}"`, path: ["messaging", "speedToLead", "template"] });
    if (c.database && c.spool) ctx.addIssue({ code: "custom", message: "use either `spool` (relay mode) or `database` (engine mode), not both", path: ["spool"] });
    if (c.database) for (const [n, s] of Object.entries(c.sources)) if (!s.tenant) ctx.addIssue({ code: "custom", message: "engine mode needs a tenant uuid on every source", path: ["sources", n, "tenant"] });
    for (const [dest, names] of Object.entries(c.routes)) {
      names.forEach((n, i) => {
        if (!(n in c.destinations)) ctx.addIssue({ code: "custom", message: `unknown destination "${n}"`, path: ["routes", dest, i] });
      });
    }
  });
export type RelayConfig = z.infer<typeof RelayConfigSchema>;
export type SourceConfig = z.infer<typeof SourceConfigSchema>;
export type DestinationConfig = z.infer<typeof DestinationConfigSchema>;
