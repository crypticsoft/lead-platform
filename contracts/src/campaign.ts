import { z } from "zod";
import { ConditionSchema, TermSchema, type Condition } from "./scoring.js";
import type { StandardSchemaV1 } from "./standard-schema.js";

/**
 * Campaign config: the capture side of a lead (fields, consent, anti-abuse) plus the decision rules, all in the one
 * rule language. Nothing here knows an industry; verticals are data. Conditions read dotted facts:
 *   fields.<key>   normalized lead field
 *   derived.<name> engine-computed, non-PII (emailDomain, isFreeMail, source, score, tier, confidence)
 *   flags.<name>   validation/heuristic flags (disposable_email, fast_fill, agent_submitted, honeypot, clock_skew, out_of_service_area)
 *   derived.emailMx | derived.emailDisposable | derived.phoneLineType   lookup check results, when declared
 */

export const FIELD_TYPES = ["text", "longtext", "email", "phone", "number", "enum", "multi_enum", "boolean", "date", "url", "postal_code"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export type PiiClass = "none" | "contact" | "sensitive";

const id = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, "ids are snake_case, start with a letter");

/** Checks a field may declare. `email_mx` and `phone_line_type` need a lookup adapter; the engine refuses to boot without one. */
export const CHECK_IDS = ["email_syntax", "email_mx", "email_disposable", "phone_e164", "phone_line_type", "zip_in_service_area"] as const;
export type CheckId = (typeof CHECK_IDS)[number];
/** The checks an adapter can answer. `email_disposable` also has a built-in seed list, so its adapter is optional. */
export const LOOKUP_CHECKS = ["email_mx", "email_disposable", "phone_line_type"] as const;
export type LookupCheck = (typeof LOOKUP_CHECKS)[number];
export const LINE_TYPES = ["mobile", "landline", "voip"] as const;
/** `unknown` is what a timeout or a failing adapter records; a check never blocks intake by being unavailable. */
export interface CheckResult {
  check: LookupCheck;
  field: string;
  result: "pass" | "fail" | "unknown" | (typeof LINE_TYPES)[number];
}

const CHECK_FIELD_TYPE: Record<CheckId, FieldType> = {
  email_syntax: "email", email_mx: "email", email_disposable: "email",
  phone_e164: "phone", phone_line_type: "phone", zip_in_service_area: "postal_code",
};

export const FieldSchema = z
  .object({
    key: id,
    label: z.string().min(1).max(120),
    type: z.enum(FIELD_TYPES),
    required: z.boolean(),
    pii: z.enum(["none", "contact", "sensitive"]),
    description: z.string().max(300).optional(),
    options: z.array(z.object({ value: z.string().min(1), label: z.string().min(1) })).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    pattern: z.string().optional(),
    normalize: z.array(z.enum(["trim", "lower", "upper", "collapse_ws"])).optional(),
    checks: z.array(z.enum(CHECK_IDS)).optional(),
  })
  .refine((f) => !["enum", "multi_enum"].includes(f.type) || (f.options?.length ?? 0) > 0, {
    message: "enum fields need options",
    path: ["options"],
  });
export type FieldDef = z.infer<typeof FieldSchema>;

export const ConsentRequirementSchema = z.object({
  id,
  purpose: z.string().min(1), // contact | marketing | sms | call_recording | data_processing | ...
  required: z.boolean(),
  text: z.string().min(10),
  /** Bump when legal text changes; the payload must echo the version the person saw. */
  textVersion: z.string().min(1),
  regimes: z.array(z.string()),
  /** Channels this consent covers. Default from `purpose`: "sms" covers sms, "call" covers call. Never inferred from "contact" or "marketing". */
  channels: z.array(z.enum(["sms", "email", "call"])).optional(),
});

export const DisqualifierSchema = z.object({
  id,
  when: ConditionSchema,
  reasonCode: z.string().min(1),
  severity: z.enum(["hard", "soft"]),
});
export type Disqualifier = z.infer<typeof DisqualifierSchema>;

export const EnrichmentPolicySchema = z.object({
  enabled: z.boolean(),
  /** Absolute cap on how far an agent or model may move the deterministic score. */
  maxAdjustment: z.number().min(0),
  minConfidence: z.number().min(0).max(1),
  /** Fields (pii: none only, enforced) that may leave the deterministic engine. */
  allowedFields: z.array(z.string()),
});
export type EnrichmentPolicy = z.infer<typeof EnrichmentPolicySchema>;

export const SlaTierSchema = z.object({
  id,
  firstResponseMinutes: z.number().int().positive(),
  businessHoursOnly: z.boolean(),
  escalateTo: z.string().optional(),
});
export type SlaTier = z.infer<typeof SlaTierSchema>;

export const DestinationSchema = z.object({
  id,
  kind: z.enum(["sales_pod", "calendar", "nurture", "manual_review", "reject"]),
  label: z.string(),
  slaTier: z.string().optional(),
  /** Opaque reference resolved server-side (queue id, calendar id). Never a secret. */
  target: z.object({ type: z.enum(["crm_queue", "calendar", "webhook", "email_sequence", "none"]), ref: z.string() }),
});
export type Destination = z.infer<typeof DestinationSchema>;

export const CampaignConfigSchema = z
  .object({
    id,
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    name: z.string().min(1),
    vertical: z.string().min(1),
    locale: z.string().min(2),
    defaultCountryCallingCode: z.string().regex(/^\d{1,3}$/),
    fields: z.array(FieldSchema).min(1),
    consent: z.array(ConsentRequirementSchema),
    /** Postal codes served. Required when a field declares `zip_in_service_area`; US ZIP+4 matches on its first five digits. */
    serviceAreaZips: z.array(z.string().min(1)).min(1).optional(),
    compliance: z.object({ regimes: z.array(z.string()), retentionDays: z.number().int().positive() }),
    scoring: z.object({
      /** Points rubric: each term's matching case adds its value (negative allowed); the sum is clamped to 0..max. */
      combine: z.literal("points"),
      max: z.number().positive(),
      terms: z.array(TermSchema),
      disqualifiers: z.array(DisqualifierSchema),
      /** Highest min first. */
      tiers: z.array(z.object({ id, min: z.number() })).min(1),
      enrichment: EnrichmentPolicySchema.optional(),
    }),
    sla: z.array(SlaTierSchema),
    /** What a qualified lead of each tier is worth to the ad platform, in cents. A tier left out sends nothing. */
    conversionValues: z.object({ byTier: z.record(z.string(), z.number().int().nonnegative()) }).optional(),
    routing: z.object({
      destinations: z.array(DestinationSchema).min(1),
      rules: z.array(z.object({ id, when: ConditionSchema, destination: z.string(), reasonCode: z.string().min(1) })),
      fallback: z.string(),
    }),
    antiAbuse: z.object({
      honeypotField: z.string().min(1),
      minFillMs: z.number().int().min(0),
      disposableEmail: z.enum(["reject", "flag", "off"]),
      maxPerIpPerHour: z.number().int().positive(),
    }),
  })
  .superRefine((c, ctx) => {
    const fieldKeys = new Map(c.fields.map((f) => [f.key, f]));
    const destIds = new Set(c.routing.destinations.map((d) => d.id));
    const slaIds = new Set(c.sla.map((s) => s.id));
    const dup = (items: { id?: string; key?: string }[], where: string) => {
      const seen = new Set<string>();
      for (const x of items) {
        const k = (x.id ?? x.key)!;
        if (seen.has(k)) ctx.addIssue({ code: "custom", message: `duplicate id "${k}"`, path: [where] });
        seen.add(k);
      }
    };
    for (const t of Object.keys(c.conversionValues?.byTier ?? {})) if (!c.scoring.tiers.some((x) => x.id === t)) ctx.addIssue({ code: "custom", message: `unknown tier "${t}"`, path: ["conversionValues", "byTier", t] });
    dup(c.fields, "fields");
    dup(c.scoring.terms, "scoring.terms");
    dup(c.routing.destinations, "routing.destinations");

    const lookedUp = new Set<CheckId>();
    c.fields.forEach((f, i) => {
      for (const check of f.checks ?? []) {
        const path = ["fields", i, "checks"];
        if (f.type !== CHECK_FIELD_TYPE[check]) ctx.addIssue({ code: "custom", message: `check "${check}" needs a ${CHECK_FIELD_TYPE[check]} field, not ${f.type}`, path });
        if ((LOOKUP_CHECKS as readonly string[]).includes(check)) {
          if (lookedUp.has(check)) ctx.addIssue({ code: "custom", message: `check "${check}" may be declared on one field only`, path });
          lookedUp.add(check);
        }
        if (check === "zip_in_service_area" && !c.serviceAreaZips) ctx.addIssue({ code: "custom", message: `check "${check}" needs serviceAreaZips`, path });
        if (check === "email_disposable" && c.antiAbuse.disposableEmail === "off") ctx.addIssue({ code: "custom", message: `check "${check}" contradicts antiAbuse.disposableEmail "off"`, path });
      }
    });

    const checkFacts = (cond: Condition, path: (string | number)[]) => {
      for (const fact of collectFacts(cond)) {
        const [ns, key] = fact.split(".");
        if (ns === "fields" && !fieldKeys.has(key!)) ctx.addIssue({ code: "custom", message: `unknown field "${key}"`, path });
      }
    };
    c.scoring.terms.forEach((t, i) => t.cases.forEach((k, j) => checkFacts(k.when, ["scoring", "terms", i, "cases", j, "when"])));
    c.scoring.disqualifiers.forEach((r, i) => checkFacts(r.when, ["scoring", "disqualifiers", i, "when"]));
    c.routing.rules.forEach((r, i) => {
      checkFacts(r.when, ["routing", "rules", i, "when"]);
      if (!destIds.has(r.destination)) ctx.addIssue({ code: "custom", message: `unknown destination "${r.destination}"`, path: ["routing", "rules", i, "destination"] });
    });
    if (!destIds.has(c.routing.fallback)) ctx.addIssue({ code: "custom", message: "fallback must be a destination id", path: ["routing", "fallback"] });
    if (!c.routing.destinations.some((d) => d.kind === "reject")) ctx.addIssue({ code: "custom", message: "a reject destination is required", path: ["routing", "destinations"] });
    if (!c.routing.destinations.some((d) => d.kind === "manual_review")) ctx.addIssue({ code: "custom", message: "a manual_review destination is required", path: ["routing", "destinations"] });
    c.routing.destinations.forEach((d, i) => {
      if (d.slaTier && !slaIds.has(d.slaTier)) ctx.addIssue({ code: "custom", message: `unknown SLA tier "${d.slaTier}"`, path: ["routing", "destinations", i, "slaTier"] });
    });
    for (const [i, k] of (c.scoring.enrichment?.allowedFields ?? []).entries()) {
      const f = fieldKeys.get(k);
      if (!f) ctx.addIssue({ code: "custom", message: `unknown field "${k}"`, path: ["scoring", "enrichment", "allowedFields", i] });
      else if (f.pii !== "none") ctx.addIssue({ code: "custom", message: `PII field "${k}" may not be sent to enrichment`, path: ["scoring", "enrichment", "allowedFields", i] });
    }
    if (c.fields.some((f) => f.key === c.antiAbuse.honeypotField)) {
      ctx.addIssue({ code: "custom", message: "honeypot must not collide with a real field", path: ["antiAbuse", "honeypotField"] });
    }
  });
export type CampaignConfig = z.infer<typeof CampaignConfigSchema>;

/** Fact keys a condition reads (`fields.zip`, `flags.fast_fill`, ...). */
export function collectFacts(cond: Condition): string[] {
  return Object.entries(cond).flatMap(([k, v]) => {
    if (k === "all" || k === "any") return (v as Condition[]).flatMap(collectFacts);
    if (k === "not") return collectFacts(v as Condition);
    return [k];
  });
}

/** Standard Schema view of the meta-schema (Zod 4 implements `~standard`). */
export const campaignConfigContract = CampaignConfigSchema as unknown as StandardSchemaV1<unknown, CampaignConfig>;

/** The lead payload every source ends up as. */
export interface LeadEnvelope {
  campaignId: string;
  campaignVersion: string;
  fields: Record<string, unknown>;
  consent: Record<string, { granted: boolean; textVersion: string } | undefined>;
  meta: {
    idempotencyKey: string;
    startedAt: number;
    submittedAt: number;
    source: "form" | "agent";
    honeypot?: string | undefined;
    utm?: Record<string, string> | undefined;
  };
  /** Advisory only. The server recomputes and never trusts this. */
  clientAssessment?: { score: number; tier: string; destination: string } | undefined;
}
