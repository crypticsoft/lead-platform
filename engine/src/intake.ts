import { createHash, createHmac, randomUUID } from "node:crypto";
import { toCanonicalInput } from "@lead-platform/adapters";
import type { CheckResult, LeadExport, SourceAdapter, SourceConfig, RelayConfig } from "@lead-platform/contracts";
import { DEFAULT_DISPOSABLE, DEFAULT_FREEMAIL, decideLead, runValidation, withCheckResults, type CompiledCampaign } from "@lead-platform/kernel";
import { ms } from "./config.js";
import { runLookups, type LookupRuntime } from "./lookups.js";

export interface IntakeInput {
  sourceName: string;
  source: SourceConfig;
  adapter: SourceAdapter;
  campaign: CompiledCampaign;
  body: unknown;
  ip: string | null;
  userAgent: string | null;
  referer: string | null;
  now: number;
  lookups?: LookupRuntime;
}

export type ConsentNote = { id: string; reason: "source_not_consent_eligible" | "unknown_consent" | "text_version_mismatch" | "malformed" };

export interface Prepared {
  lead: LeadExport;
  /** Destination names the lead is routed to (after the campaign's routing decision and config `routes`). */
  destinations: string[];
  routeKind: string;
  reasonCodes: string[];
  consentNotes: ConsentNote[];
  dedupeKey: string;
  correlationId: string;
  trace: unknown[];
  /** Lookup results for declared checks; verdicts only, never the value looked up. */
  checks: CheckResult[];
}

export type PrepareResult = { ok: true; value: Prepared } | { ok: false; issues: { path: string; message: string; code?: string }[]; consentNotes: ConsentNote[] };

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Source payload -> campaign pipeline -> routed lead. Apart from the injected clock and lookups: nothing is stored or sent,
 * so `intake.validate` (a dry run) and the real intake share exactly this path.
 *
 * Consent is evidence the server writes, not a claim the payload makes: `consent_<id>=<text version>` is accepted
 * only when the version equals the campaign's current text, only for sources allowed to create consent, and the time,
 * IP, user agent and page come from the request. A rejected claim is dropped (and reported), never a rejection of the lead.
 */
export async function prepare(cfg: RelayConfig, hashSalt: string, i: IntakeInput): Promise<PrepareResult> {
  const input = toCanonicalInput(i.adapter, i.body, i.source.mapping);
  const config = i.campaign.config;
  const receivedAt = new Date(i.now).toISOString();
  const notes: ConsentNote[] = [];
  const consent: Record<string, { granted: boolean; textVersion: string; textHash?: string; grantedAt: string; ip: string | null; userAgent: string | null; pageUrl: string | null; source: string }> = {};
  const pageUrl = str(input.attribution.pageUrl) ?? str(input.attribution.page_url) ?? str(input.attribution.landingUrl) ?? str(input.attribution.landing_url) ?? i.referer ?? null;

  for (const c of input.consents) {
    const id = typeof c.channel === "string" ? c.channel : "";
    const ver = typeof c.disclosureVersion === "string" ? c.disclosureVersion : "";
    if (!id || !ver) { notes.push({ id: id || "?", reason: "malformed" }); continue; }
    const req = config.consent.find((r) => r.id === id);
    if (!req) { notes.push({ id, reason: "unknown_consent" }); continue; }
    if (!i.source.consentEligible) { notes.push({ id, reason: "source_not_consent_eligible" }); continue; }
    if (req.textVersion !== ver) { notes.push({ id, reason: "text_version_mismatch" }); continue; }
    consent[id] = { granted: true, textVersion: ver, textHash: sha(req.text), grantedAt: receivedAt, ip: i.ip, userAgent: i.userAgent, pageUrl: str(c.pageUrl) ?? pageUrl, source: i.sourceName };
  }

  const fields = { ...input.fields };
  const startedAt = Number(fields.startedAt ?? input.attribution.startedAt);
  delete fields.startedAt;
  const utm = Object.fromEntries(Object.entries(input.attribution).filter(([k, v]) => k.startsWith("utm_") && typeof v === "string").map(([k, v]) => [k, v as string]));
  const candidate = {
    campaignId: config.id,
    campaignVersion: config.version,
    fields,
    consent: Object.fromEntries(Object.entries(consent).map(([k, v]) => [k, { granted: v.granted, textVersion: v.textVersion }])),
    meta: {
      idempotencyKey: randomUUID(),
      // A server-to-server source cannot say how long a person took; assume a normal fill rather than flagging it fast.
      startedAt: Number.isFinite(startedAt) ? startedAt : i.now - 60_000,
      submittedAt: i.now,
      source: "form" as const,
      ...(typeof fields[config.antiAbuse.honeypotField] === "string" ? { honeypot: fields[config.antiAbuse.honeypotField] as string } : {}),
      ...(Object.keys(utm).length ? { utm } : {}),
    },
  };
  const deps = { now: () => i.now, disposableDomains: DEFAULT_DISPOSABLE, freeMailDomains: DEFAULT_FREEMAIL };
  // Typed JSON validates strictly; vendor and form payloads carry everything as strings, so they get the coercing schema.
  // Whichever passes is used; if neither does, the strict schema's issues are the ones reported.
  let v = await runValidation(i.campaign, i.campaign.strictSchema, candidate, deps);
  if (v.status === "invalid") {
    const coerced = await runValidation(i.campaign, i.campaign.formSchema, candidate, deps);
    if (coerced.status !== "invalid") v = coerced;
  }
  if (v.status === "invalid") return { ok: false, issues: v.issues.map((x) => ({ path: x.path ?? "", message: x.message, ...(x.code ? { code: x.code } : {}) })), consentNotes: notes };
  // A lead already rejected (honeypot, disposable) is not worth a lookup.
  const checks = i.lookups && v.status === "valid" ? await runLookups(i.campaign, v.lead.fields, i.lookups) : [];
  const routed = decideLead(i.campaign, withCheckResults(i.campaign, v, checks), "authoritative", i.now);

  const phone = str(routed.lead.fields.phone);
  const email = str(routed.lead.fields.email) ?? str(routed.lead.fields.work_email);
  const identity = phone ? `p:${phone}` : email ? `e:${email}` : `n:${randomUUID()}`;
  const a = input.attribution;
  const lead: LeadExport = {
    leadId: randomUUID(),
    campaignId: config.id,
    receivedAt,
    fields: routed.lead.fields,
    score: routed.scoring?.score ?? 0,
    tier: routed.scoring?.tier ?? "rejected",
    route: routed.routing.destination.id,
    reasons: routed.routing.reasonCodes,
    attribution: {
      ...(str(a.gclid) ? { gclid: str(a.gclid)! } : {}),
      ...(str(a.fbclid) ? { fbclid: str(a.fbclid)! } : {}),
      ...Object.fromEntries((["ttclid", "gbraid", "wbraid", "msclkid", "li_fat_id"] as const).flatMap((k) => (str(a[k]) ? [[k, str(a[k])!]] : []))),
      ...(Number.isFinite(Date.parse(str(a.clickAt) ?? "")) ? { clickAt: new Date(str(a.clickAt)!).toISOString() } : {}),
      ...(Object.keys(utm).length ? { utm } : {}),
    },
    consent,
  };
  return {
    ok: true,
    value: {
      lead,
      destinations: cfg.routes[routed.routing.destination.id] ?? [],
      routeKind: routed.routing.destination.kind,
      reasonCodes: routed.routing.reasonCodes,
      consentNotes: notes,
      dedupeKey: createHmac("sha256", hashSalt).update(`${config.id}:${identity}`).digest("hex"),
      correlationId: input.correlationId?.slice(0, 200) ?? lead.leadId,
      trace: routed.trace,
      checks,
    },
  };
}

export const windowMs = (cfg: RelayConfig) => ms(cfg.dedupe.window);
