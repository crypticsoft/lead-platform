import { readFileSync } from "node:fs";
import { compileCampaign, DEFAULT_DISPOSABLE, DEFAULT_FREEMAIL } from "@lead-platform/kernel";

const load = (f: string) => JSON.parse(readFileSync(new URL(`../../contracts/fixtures/campaigns/${f}`, import.meta.url), "utf8"));

export const NOW = 1_766_000_000_000;
export const b2b = compileCampaign(load("b2b-demo.json"));
export const hvac = compileCampaign(load("home-services-quote.json"));
export const deps = { now: () => NOW, disposableDomains: DEFAULT_DISPOSABLE, freeMailDomains: DEFAULT_FREEMAIL };

export const b2bLead = (fields: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  campaignId: "b2b_enterprise_demo",
  campaignVersion: "3.2.0",
  fields: {
    full_name: "  Ada   Lovelace ", work_email: " Ada@Example-Corp.com ", company: "Example Corp",
    company_size: "1000_plus", role: "exec", timeline: "now", seats: 800, integrations: ["salesforce"],
    ...fields,
  },
  consent: { contact: { granted: true, textVersion: "2026-09" } },
  meta: { idempotencyKey: "7c2b1c1e-6c8a-4e7b-9f0a-2b3c4d5e6f70", startedAt: NOW - 30_000, submittedAt: NOW, source: "form" },
  ...extra,
});

export const hvacLead = (fields: Record<string, unknown> = {}) => ({
  campaignId: "hvac_quote_request",
  campaignVersion: "1.4.0",
  fields: { first_name: "Sam", phone: "(512) 555-0142", zip: "78701", service: "install", urgency: "this_week", homeowner: true, ...fields },
  consent: { sms_calls: { granted: true, textVersion: "tcpa-2026-03" } },
  meta: { idempotencyKey: "0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a00", startedAt: NOW - 20_000, submittedAt: NOW, source: "form" },
});
