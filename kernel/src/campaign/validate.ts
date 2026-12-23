import { validateStandard, type CheckResult, type LeadEnvelope, type NormalizedIssue, type StandardSchemaV1 } from "@lead-platform/contracts";
import type { CompiledCampaign } from "./compile.js";
import type { CampaignFacts, TraceEvent } from "./facts.js";

export interface ValidationDeps {
  now(): number;
  disposableDomains: ReadonlySet<string>;
  freeMailDomains: ReadonlySet<string>;
}

export type ValidationResult =
  | { status: "invalid"; issues: NormalizedIssue[]; trace: TraceEvent[] }
  | { status: "rejected"; lead: LeadEnvelope; facts: CampaignFacts; reasonCodes: string[]; trace: TraceEvent[] }
  | { status: "valid"; lead: LeadEnvelope; facts: CampaignFacts; reasonCodes: string[]; trace: TraceEvent[] };

export const DEFAULT_FREEMAIL: ReadonlySet<string> = new Set(["gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "aol.com", "proton.me"]);
/** Seed list only. The engine keeps a maintained list (and MX checks as a lookup); this is a hint. */
export const DEFAULT_DISPOSABLE: ReadonlySet<string> = new Set(["mailinator.com", "10minutemail.com", "guerrillamail.com", "trashmail.com", "yopmail.com", "tempmail.dev"]);

/** Schema -> normalization -> consent trace -> heuristics -> derived non-PII facts. Pure given `deps`. */
export async function runValidation(
  compiled: CompiledCampaign,
  schema: StandardSchemaV1<unknown, LeadEnvelope>,
  candidate: unknown,
  deps: ValidationDeps,
): Promise<ValidationResult> {
  const trace: TraceEvent[] = [];
  const { config } = compiled;

  const parsed = await validateStandard(schema, candidate);
  if (!parsed.ok) {
    trace.push({ stage: "validate", id: "schema", outcome: "fail", detail: `${parsed.issues.length} issue(s)` });
    return { status: "invalid", issues: parsed.issues, trace };
  }
  const lead = parsed.value;
  trace.push({ stage: "validate", id: "schema", outcome: "pass", detail: "normalized via schema transforms" });

  // The schema already enforces required consent and the text version; record which version each grant was against.
  for (const c of config.consent) {
    const g = lead.consent[c.id];
    trace.push({
      stage: "validate",
      id: `consent:${c.id}`,
      outcome: g?.granted ? "pass" : c.required ? "fail" : "skip",
      detail: g ? `v=${g.textVersion}` : "absent",
    });
  }

  const flags: Record<string, boolean> = {};
  const reasonCodes: string[] = [];
  const flag = (id: string, detail?: string) => {
    flags[id] = true;
    trace.push({ stage: "heuristics", id, outcome: "flag", ...(detail ? { detail } : {}) });
  };

  if (lead.meta.honeypot) flag("honeypot");
  const fillMs = lead.meta.submittedAt - lead.meta.startedAt;
  if (fillMs < config.antiAbuse.minFillMs) flag("fast_fill", `${fillMs}ms`);
  if (lead.meta.submittedAt > deps.now() + 60_000) flag("clock_skew");
  if (lead.meta.source === "agent") flag("agent_submitted");

  const derived: Record<string, unknown> = { source: lead.meta.source };
  const emailField = config.fields.find((f) => f.type === "email" && lead.fields[f.key]);
  if (emailField) {
    const domain = String(lead.fields[emailField.key]).split("@")[1] ?? "";
    derived.emailDomain = domain;
    derived.isFreeMail = deps.freeMailDomains.has(domain);
  }
  if (config.antiAbuse.disposableEmail !== "off") {
    const disposable = config.fields.some((f) => (f === emailField || f.checks?.includes("email_disposable")) && deps.disposableDomains.has(String(lead.fields[f.key] ?? "").split("@")[1] ?? ""));
    if (disposable) flag("disposable_email");
  }
  for (const f of config.fields) {
    const zip = lead.fields[f.key];
    if (f.checks?.includes("zip_in_service_area") && typeof zip === "string" && zip && !inServiceArea(zip, config.serviceAreaZips ?? [])) flag("out_of_service_area");
  }

  const facts: CampaignFacts = { fields: lead.fields, derived, flags };
  const rejectDisposable = flags.disposable_email && config.antiAbuse.disposableEmail === "reject";
  if (flags.honeypot) reasonCodes.push("VAL_BOT_HONEYPOT");
  if (rejectDisposable) reasonCodes.push("VAL_DISPOSABLE_EMAIL");
  if (flags.fast_fill) reasonCodes.push("VAL_FAST_FILL");

  return flags.honeypot || rejectDisposable
    ? { status: "rejected", lead, facts, reasonCodes, trace }
    : { status: "valid", lead, facts, reasonCodes, trace };
}

const zipKey = (z: string) => {
  const t = z.trim().toUpperCase();
  return /^\d{5}(-?\d{4})?$/.test(t) ? t.slice(0, 5) : t;
};
const inServiceArea = (zip: string, served: readonly string[]) => served.some((s) => zipKey(s) === zipKey(zip));

const RESULT_FACT = { email_mx: "emailMx", email_disposable: "emailDisposable", phone_line_type: "phoneLineType" } as const;

/**
 * Fold lookup results (obtained outside the kernel) into a validated lead: each becomes a `derived` fact, and a
 * disposable verdict raises the same flag, and the same reject policy, as the built-in list.
 */
export function withCheckResults<V extends Exclude<ValidationResult, { status: "invalid" }>>(
  compiled: CompiledCampaign,
  v: V,
  results: readonly CheckResult[],
): Exclude<ValidationResult, { status: "invalid" }> {
  if (!results.length) return v;
  const derived = { ...v.facts.derived };
  const flags = { ...v.facts.flags };
  const reasonCodes = [...v.reasonCodes];
  const trace: TraceEvent[] = [...v.trace];
  let status = v.status;
  for (const r of results) {
    derived[RESULT_FACT[r.check]] = r.result;
    trace.push({ stage: "heuristics", id: r.check, outcome: r.result === "fail" ? "fail" : r.result === "unknown" ? "skip" : "pass", detail: r.result });
    if (r.check === "email_disposable" && r.result === "fail" && !flags.disposable_email && compiled.config.antiAbuse.disposableEmail !== "off") {
      flags.disposable_email = true;
      if (compiled.config.antiAbuse.disposableEmail === "reject") {
        status = "rejected";
        reasonCodes.push("VAL_DISPOSABLE_EMAIL");
      }
    }
  }
  return { status, lead: v.lead, facts: { ...v.facts, derived, flags }, reasonCodes, trace };
}
