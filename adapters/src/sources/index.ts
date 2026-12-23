import { FacetSchema, type CanonicalInput, type SourceAdapter } from "@lead-platform/contracts";
import { getPath, isPlainObject } from "../lib/util.js";

/** Keys that are first-touch attribution rather than lead fields, wherever they appear in a flat payload. */
export const ATTRIBUTION_KEYS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
  "gclid", "gbraid", "wbraid", "fbclid", "msclkid", "ttclid", "li_fat_id",
  "landingUrl", "landing_url", "pageUrl", "page_url", "referrer",
]);
/** Transport, not data. Dropped from flat payloads. */
const RESERVED = new Set(["source", "turnstileToken", "cf-turnstile-response", "google_key"]);

/**
 * Flat payloads (HTML form posts, generic JSON): attribution keys go to attribution, `consent_<id>=<text version>`
 * becomes a consent claim (`<input type=checkbox name=consent_sms_calls value=tcpa-2026-03>`), the rest are fields.
 */
export function fromFlat(body: unknown): CanonicalInput {
  const out: CanonicalInput = { fields: {}, consents: [], attribution: {} };
  if (!isPlainObject(body)) return out;
  for (const [k, v] of Object.entries(body)) {
    if (RESERVED.has(k)) continue;
    if (k === "correlationId") {
      if (typeof v === "string") out.correlationId = v;
    } else if (k.startsWith("consent_")) out.consents.push({ channel: k.slice("consent_".length), disclosureVersion: v });
    else if (ATTRIBUTION_KEYS.has(k)) out.attribution[k] = v;
    else out.fields[k] = v;
  }
  return out;
}

const facet = (id: string, title: string, summary: string) =>
  FacetSchema.parse({
    adapterId: id, kind: "source", title,
    setup: [{ id: "send_sample", summary, probe: "sample_parse" }],
    probes: [{ id: "sample_parse", summary: "Parse a built-in sample payload; no network", effect: "read" }],
    dataSources: ["form.web"],
  });

export const canonicalSource: SourceAdapter = {
  id: "canonical",
  facet: facet("canonical", "Canonical JSON", "POST {fields, consents, attribution} as JSON"),
  flatten: (b) => (isPlainObject(b) ? (isPlainObject(b.fields) ? { ...b, ...b.fields } : b) : {}),
  toCanonical(body) {
    if (!isPlainObject(body) || !isPlainObject(body.fields)) return fromFlat(body);
    return {
      fields: { ...body.fields },
      consents: Array.isArray(body.consents) ? (body.consents as CanonicalInput["consents"]) : [],
      attribution: isPlainObject(body.attribution) ? { ...body.attribution } : {},
      ...(typeof body.correlationId === "string" ? { correlationId: body.correlationId } : {}),
    };
  },
};

export const genericSource: SourceAdapter = {
  id: "generic",
  facet: facet("generic", "Generic form or JSON", "POST a flat form or JSON object"),
  flatten: (b) => (isPlainObject(b) ? b : {}),
  toCanonical: fromFlat,
};

// https://developers.google.com/google-ads/webhook/docs/implementation
const GOOGLE_COLUMNS: Record<string, string> = {
  FULL_NAME: "fullName", FIRST_NAME: "firstName", LAST_NAME: "lastName", EMAIL: "email", PHONE_NUMBER: "phone",
  POSTAL_CODE: "zip", CITY: "city", REGION: "region", COUNTRY: "country", STREET_ADDRESS: "streetAddress",
  COMPANY_NAME: "company", JOB_TITLE: "jobTitle", WORK_EMAIL: "workEmail", WORK_PHONE: "workPhone",
};

export const googleAdsSource: SourceAdapter = {
  id: "google-ads-lead-form",
  facet: facet("google-ads-lead-form", "Google Ads lead form", "Paste the webhook URL and key into the lead form's delivery settings"),
  bodyKeyField: "google_key",
  flatten(body) {
    if (!isPlainObject(body)) return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) if (k !== "user_column_data" && k !== "google_key") out[k] = v;
    for (const col of Array.isArray(body.user_column_data) ? body.user_column_data : []) {
      if (isPlainObject(col) && typeof col.column_id === "string") out[col.column_id] = col.string_value;
    }
    return out;
  },
  toCanonical(body) {
    const flat = this.flatten(body);
    const fields: Record<string, unknown> = {};
    const cols = isPlainObject(body) && Array.isArray(body.user_column_data) ? body.user_column_data : [];
    for (const col of cols) {
      if (!isPlainObject(col) || typeof col.column_id !== "string") continue;
      fields[GOOGLE_COLUMNS[col.column_id] ?? col.column_id] = col.string_value;
    }
    const attribution: Record<string, unknown> = {};
    const meta: Record<string, string> = {
      gcl_id: "gclid", lead_id: "google_lead_id", campaign_id: "google_campaign_id", form_id: "google_form_id",
      adgroup_id: "google_adgroup_id", creative_id: "google_creative_id", is_test: "is_test",
    };
    for (const [from, to] of Object.entries(meta)) if (flat[from] !== undefined) attribution[to] = flat[from];
    return { fields, consents: [], attribution, ...(typeof flat.lead_id === "string" ? { correlationId: `google:${flat.lead_id}` } : {}) };
  },
};

// https://www.typeform.com/developers/webhooks/
function typeformAnswer(a: Record<string, unknown>): unknown {
  const t = a.type as string;
  if (t === "choice") return getPath(a, "choice.label") ?? getPath(a, "choice.other");
  if (t === "choices") return getPath(a, "choices.labels");
  return a[t];
}

export const typeformSource: SourceAdapter = {
  id: "typeform",
  facet: facet("typeform", "Typeform", "Add a webhook in the form's Connect panel with the secret"),
  hmacDefaults: { header: "typeform-signature", algorithm: "sha256", encoding: "base64", prefix: "sha256=" },
  flatten(body) {
    const fr = isPlainObject(body) ? body.form_response : undefined;
    if (!isPlainObject(fr)) return {};
    const out: Record<string, unknown> = { ...(isPlainObject(fr.hidden) ? fr.hidden : {}), form_id: fr.form_id, token: fr.token };
    for (const a of Array.isArray(fr.answers) ? fr.answers : []) {
      if (!isPlainObject(a) || !isPlainObject(a.field)) continue;
      out[(a.field.ref ?? a.field.id) as string] = typeformAnswer(a);
    }
    return out;
  },
  toCanonical(body) {
    const fr = isPlainObject(body) && isPlainObject(body.form_response) ? body.form_response : {};
    const out: CanonicalInput = { fields: {}, consents: [], attribution: {} };
    for (const a of Array.isArray(fr.answers) ? fr.answers : []) {
      if (!isPlainObject(a) || !isPlainObject(a.field)) continue;
      const key = a.type === "email" ? "email" : a.type === "phone_number" ? "phone" : ((a.field.ref ?? a.field.id) as string);
      out.fields[key] = typeformAnswer(a);
    }
    for (const [k, v] of Object.entries(isPlainObject(fr.hidden) ? fr.hidden : {})) (ATTRIBUTION_KEYS.has(k) ? out.attribution : out.fields)[k] = v;
    if (typeof fr.token === "string") out.correlationId = `typeform:${fr.token}`;
    return out;
  },
};

/** The sources that ship in the box. Agents add more through plugins; nothing else is built in. */
export const BUILTIN_SOURCES: SourceAdapter[] = [canonicalSource, genericSource, googleAdsSource, typeformSource];

/**
 * mapping: { "<target>": "<path in the flattened payload>" }. Targets are a campaign field key, "attribution.<key>"
 * or "correlationId". Consent claims always come from the adapter's own conversion: a vendor payload cannot carry
 * evidence of what text the person saw.
 */
export function toCanonicalInput(source: SourceAdapter, body: unknown, mapping: Record<string, string> | undefined): CanonicalInput {
  const base = source.toCanonical(body);
  if (!mapping) return base;
  const flat = source.flatten(body);
  const out: CanonicalInput = { fields: {}, consents: base.consents, attribution: { ...base.attribution } };
  if (base.correlationId) out.correlationId = base.correlationId;
  for (const [target, path] of Object.entries(mapping)) {
    const v = getPath(flat, path);
    if (v === undefined) continue;
    if (target === "correlationId") out.correlationId = String(v);
    else if (target.startsWith("attribution.")) out.attribution[target.slice("attribution.".length)] = v;
    else out.fields[target.replace(/^fields\./, "")] = v;
  }
  return out;
}
