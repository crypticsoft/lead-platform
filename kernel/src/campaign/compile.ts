import { z } from "zod";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import {
  CampaignConfigSchema,
  type CampaignConfig,
  type FieldDef,
  type LeadEnvelope,
  type NormalizedIssue,
  type StandardSchemaV1,
} from "@lead-platform/contracts";
import { validateCondition } from "../condition.js";

export type Mode = "form" | "strict";
type Normalizer = NonNullable<FieldDef["normalize"]>[number];

export interface CompiledCampaign {
  config: CampaignConfig;
  /** Coerces FormData strings (browser form path). */
  formSchema: StandardSchemaV1<unknown, LeadEnvelope>;
  /** Typed JSON only (agents and server). Same transforms and normalization. */
  strictSchema: StandardSchemaV1<unknown, LeadEnvelope>;
  /** Fields only: what an agent may supply. */
  agentFieldsSchema: StandardSchemaV1<unknown, Record<string, unknown>>;
  agentFieldsJsonSchema: Record<string, unknown>;
  envelopeJsonSchema: Record<string, unknown>;
  field(key: string): FieldDef | undefined;
  htmlConstraints(key: string): Record<string, string | boolean>;
}

export class CampaignConfigError extends Error {
  constructor(public readonly issues: NormalizedIssue[]) {
    super(`Invalid campaign config:\n${issues.map((i) => `  ${i.path}: ${i.message}`).join("\n")}`);
  }
}

const DEFAULT_MAX: Partial<Record<FieldDef["type"], number>> = { text: 200, longtext: 5000, email: 254, url: 2048 };

function applyNormalizers(v: string, ns: readonly Normalizer[] = ["trim"]): string {
  let out = v;
  for (const n of ns) {
    if (n === "trim") out = out.trim();
    if (n === "lower") out = out.toLowerCase();
    if (n === "upper") out = out.toUpperCase();
    if (n === "collapse_ws") out = out.replace(/\s+/g, " ");
  }
  return out;
}

/** E.164 via libphonenumber, with the campaign's default calling code. Undefined when the number is not valid. */
export function toE164(raw: string, defaultCallingCode: string): string | undefined {
  const p = parsePhoneNumberFromString(raw, { defaultCallingCode: defaultCallingCode as never });
  return p?.isValid() ? p.number : undefined;
}

function fieldSchema(f: FieldDef, mode: Mode, cc: string): z.ZodType {
  const desc = f.description ?? f.label;
  const max = f.max ?? DEFAULT_MAX[f.type];
  let s: z.ZodType;

  switch (f.type) {
    case "text":
    case "longtext":
    case "postal_code": {
      let t = z.string().max(max ?? 5000);
      if (f.min != null) t = t.min(f.min);
      if (f.pattern) t = t.regex(new RegExp(f.pattern));
      const norms = f.normalize ?? (f.type === "postal_code" ? ["trim", "upper"] : ["trim", "collapse_ws"]);
      s = z.string().transform((v) => applyNormalizers(v, norms as Normalizer[])).pipe(t);
      break;
    }
    case "email":
      s = z.string().transform((v) => v.trim().toLowerCase()).pipe(z.email().max(254));
      break;
    case "url":
      s = z.string().transform((v) => v.trim()).pipe(z.url({ protocol: /^https?$/ }).max(max ?? 2048));
      break;
    case "phone":
      s = z
        .string()
        .max(32)
        .transform((v, ctx) => {
          const e164 = toE164(v, cc);
          if (!e164) {
            ctx.issues.push({ code: "custom", message: "Enter a valid phone number", input: v });
            return z.NEVER;
          }
          return e164;
        });
      break;
    case "number": {
      let n = mode === "form" ? z.coerce.number() : z.number();
      if (f.min != null) n = n.min(f.min);
      if (f.max != null) n = n.max(f.max);
      s = n;
      break;
    }
    case "enum":
      s = z.enum(f.options!.map((o) => o.value) as [string, ...string[]]);
      break;
    case "multi_enum": {
      let a = z.array(z.enum(f.options!.map((o) => o.value) as [string, ...string[]]));
      if (f.required) a = a.min(f.min ?? 1);
      if (f.max != null) a = a.max(f.max);
      s = a;
      break;
    }
    case "boolean":
      s = mode === "form" ? z.stringbool() : z.boolean();
      break;
    case "date":
      s = z.iso.date();
      break;
  }

  if (!f.required) {
    s = mode === "form" ? z.preprocess((v) => (v === "" || v === null ? undefined : v), s.optional()) : s.optional();
  }
  return s.describe(desc);
}

function envelopeSchema(config: CampaignConfig, mode: Mode) {
  const shape: Record<string, z.ZodType> = {};
  for (const f of config.fields) shape[f.key] = fieldSchema(f, mode, config.defaultCountryCallingCode);
  const fields = z.strictObject(shape);

  const consentShape: Record<string, z.ZodType> = {};
  for (const c of config.consent) {
    const entry = z.object({
      granted: c.required ? z.literal(true) : z.boolean(),
      textVersion: z.literal(c.textVersion),
    });
    consentShape[c.id] = c.required ? entry : entry.optional();
  }

  const envelope = z.strictObject({
    campaignId: z.literal(config.id),
    campaignVersion: z.literal(config.version),
    fields,
    consent: z.strictObject(consentShape),
    meta: z.strictObject({
      idempotencyKey: z.uuid(),
      startedAt: z.number().int().nonnegative(),
      submittedAt: z.number().int().nonnegative(),
      source: z.enum(["form", "agent"]),
      // Not validated as "empty" on purpose: bots get a normal-looking response and the heuristics flag them.
      honeypot: z.string().max(500).optional(),
      utm: z.record(z.string().regex(/^utm_[a-z]+$/), z.string().max(200)).optional(),
    }),
    clientAssessment: z.object({ score: z.number(), tier: z.string().max(40), destination: z.string().max(80) }).optional(),
  });
  return { envelope, fields };
}

export function compileCampaign(input: unknown): CompiledCampaign {
  const parsed = CampaignConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new CampaignConfigError(parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message, code: i.code })));
  }
  const config = parsed.data;
  const conds = [
    ...config.scoring.terms.flatMap((t) => t.cases.map((c) => c.when)),
    ...config.scoring.disqualifiers.map((d) => d.when),
    ...config.routing.rules.map((r) => r.when),
  ];
  conds.forEach((c) => validateCondition(c));

  const form = envelopeSchema(config, "form");
  const strict = envelopeSchema(config, "strict");
  const byKey = new Map(config.fields.map((f) => [f.key, f]));
  const jsonOpts = { io: "input", unrepresentable: "any", target: "draft-2020-12" } as const;

  return {
    config,
    formSchema: form.envelope as never,
    strictSchema: strict.envelope as never,
    agentFieldsSchema: strict.fields as never,
    agentFieldsJsonSchema: z.toJSONSchema(strict.fields, jsonOpts) as Record<string, unknown>,
    envelopeJsonSchema: z.toJSONSchema(strict.envelope, jsonOpts) as Record<string, unknown>,
    field: (k) => byKey.get(k),
    htmlConstraints: (k) => htmlConstraintsFor(byKey.get(k)),
  };
}

/** Mirror the schema into native Constraint Validation attributes (works with JS disabled). */
export function htmlConstraintsFor(f: FieldDef | undefined): Record<string, string | boolean> {
  if (!f) return {};
  const a: Record<string, string | boolean> = { name: f.key, required: f.required };
  const typeMap: Partial<Record<FieldDef["type"], string>> = {
    email: "email", phone: "tel", number: "number", url: "url", date: "date", boolean: "checkbox", text: "text", postal_code: "text",
  };
  if (typeMap[f.type]) a.type = typeMap[f.type]!;
  if (f.type === "email") a.autocomplete = "email";
  if (f.type === "phone") a.autocomplete = "tel";
  if (f.type === "postal_code") a.autocomplete = "postal-code";
  if (f.type === "number") {
    if (f.min != null) a.min = String(f.min);
    if (f.max != null) a.max = String(f.max);
  } else if (["text", "longtext", "postal_code"].includes(f.type)) {
    if (f.min != null) a.minlength = String(f.min);
    a.maxlength = String(f.max ?? DEFAULT_MAX[f.type] ?? 5000);
    if (f.pattern) a.pattern = f.pattern;
  }
  return a;
}
