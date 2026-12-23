import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { campaignConfigContract, defineStandardSchema, toFieldErrors, validateStandard } from "@lead-platform/contracts";
import { CampaignConfigError, compileCampaign, runLeadPipeline } from "../src/index.js";
import { b2b, b2bLead, deps, hvac, hvacLead } from "./fixtures.js";

const b2bEnterpriseSaas = JSON.parse(readFileSync(new URL("../../contracts/fixtures/campaigns/b2b-demo.json", import.meta.url), "utf8"));

describe("campaign config contract", () => {
  it("both vertical configs compile through the same meta-schema", () => {
    expect(b2b.config.vertical).toBe("b2b_saas");
    expect(hvac.config.vertical).toBe("home_services");
  });

  it("is consumable as a Standard Schema", async () => {
    expect(campaignConfigContract["~standard"].version).toBe(1);
    const r = await validateStandard(campaignConfigContract, b2bEnterpriseSaas);
    expect(r.ok).toBe(true);
  });

  it("rejects dangling references and PII in enrichment allow-list", () => {
    const bad = structuredClone(b2bEnterpriseSaas) as any;
    bad.routing.rules[0].destination = "nope";
    bad.scoring.terms[0].cases[0].when = { "fields.ghost": { eq: 1 } };
    bad.scoring.enrichment.allowedFields = ["work_email"];
    try {
      compileCampaign(bad);
      expect.fail("should throw");
    } catch (e) {
      const paths = (e as CampaignConfigError).issues.map((i) => i.message);
      expect(paths).toEqual(expect.arrayContaining([
        'unknown destination "nope"', 'unknown field "ghost"', 'PII field "work_email" may not be sent to enrichment',
      ]));
    }
  });
});

describe("lead payload schemas", () => {
  it("strict schema normalizes (trim, lowercase, collapse whitespace, E.164)", async () => {
    const r = await validateStandard(b2b.strictSchema, b2bLead());
    expect(r.ok && r.value.fields).toMatchObject({ full_name: "Ada Lovelace", work_email: "ada@example-corp.com" });
    const h = await validateStandard(hvac.strictSchema, hvacLead());
    expect(h.ok && h.value.fields.phone).toBe("+15125550142");
  });

  it("form schema coerces FormData strings; strict schema does not", async () => {
    const formish = hvacLead({ homeowner: "true", system_age_years: "14" });
    expect((await validateStandard(hvac.formSchema, formish)).ok).toBe(true);
    expect((await validateStandard(hvac.strictSchema, formish)).ok).toBe(false);
  });

  it("requires consent with the current text version", async () => {
    const stale = { ...b2bLead(), consent: { contact: { granted: true, textVersion: "2025-01" } } };
    const r = await validateStandard(b2b.strictSchema, stale);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.map((i) => i.path)).toContain("consent.contact.textVersion");
  });

  it("maps issues onto form control names with human messages", async () => {
    const r = await validateStandard(b2b.strictSchema, b2bLead({ work_email: "nope", company_size: "huge" }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const errs = toFieldErrors(r.issues, { label: (k) => b2b.field(k)?.label });
      expect(Object.keys(errs)).toEqual(expect.arrayContaining(["work_email", "company_size"]));
      expect(errs.company_size?.[0]).toMatch(/Company size/);
    }
  });

  it("exports JSON Schema for agent discovery without consent/meta", () => {
    const js = b2b.agentFieldsJsonSchema as any;
    expect(js.type).toBe("object");
    expect(js.required).toEqual(expect.arrayContaining(["work_email", "company_size"]));
    expect(js.properties.company_size.enum).toContain("1000_plus");
    expect(js.properties.work_email.description).toMatch(/Corporate email/);
    expect(js.additionalProperties).toBe(false);
    expect(JSON.stringify(js)).not.toContain("consent");
  });

  it("pipeline runs on a non-Zod Standard Schema (validator decoupling)", async () => {
    const handRolled = defineStandardSchema("hand-rolled", (v: any) =>
      v?.fields?.work_email?.includes("@") ? { value: v } : { issues: [{ message: "email required", path: ["fields", "work_email"] }] });
    const ok = await runLeadPipeline(b2b, handRolled as any, b2bLead(), deps, "advisory");
    expect(ok.status).toBe("routed");
    const bad = await runLeadPipeline(b2b, handRolled as any, b2bLead({ work_email: "x" }), deps, "advisory");
    expect(bad.status === "invalid" && bad.issues[0]?.path).toBe("fields.work_email");
  });
});
