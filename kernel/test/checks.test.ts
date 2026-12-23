import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compileCampaign, runValidation, withCheckResults } from "@lead-platform/kernel";
import { deps, hvacLead } from "./fixtures.js";

const base = () => JSON.parse(readFileSync(new URL("../../contracts/fixtures/campaigns/home-services-quote.json", import.meta.url), "utf8"));
type Raw = ReturnType<typeof base>;
const withChecks = (checks: Record<string, string[]>, edit: (c: Raw) => void = () => {}) => {
  const c = base();
  for (const f of c.fields) if (checks[f.key]) f.checks = checks[f.key];
  edit(c);
  return c;
};
const run = async (c: Raw, fields: Record<string, unknown> = {}) => {
  const compiled = compileCampaign(c);
  const v = await runValidation(compiled, compiled.strictSchema, hvacLead(fields), deps);
  if (v.status === "invalid") throw new Error(JSON.stringify(v.issues));
  return { compiled, v };
};

describe("declaring checks", () => {
  it("keeps what a field declares instead of dropping it", () => {
    expect(compileCampaign(withChecks({ phone: ["phone_e164", "phone_line_type"] })).field("phone")!.checks).toEqual(["phone_e164", "phone_line_type"]);
  });

  it.each([
    ["a check on the wrong field type", withChecks({ phone: ["email_mx"] }), /needs a email field/],
    ["an unknown check", withChecks({ email: ["email_vibes"] }), /checks/],
    ["a service-area check with no service area", withChecks({ zip: ["zip_in_service_area"] }), /serviceAreaZips/],
    ["a disposable check with the policy off", withChecks({ email: ["email_disposable"] }, (c) => (c.antiAbuse.disposableEmail = "off")), /contradicts/],
    ["one lookup check on two fields", withChecks({ email: ["email_mx"] }, (c) => c.fields.push({ key: "alt_email", label: "Other email", type: "email", required: false, pii: "contact", checks: ["email_mx"] })), /one field only/],
  ])("refuses %s", (_n, campaign, message) => {
    expect(() => compileCampaign(campaign)).toThrow(message);
  });
});

describe("service area", () => {
  const c = withChecks({ zip: ["zip_in_service_area"] }, (x) => (x.serviceAreaZips = ["78701"]));
  it("flags a ZIP outside the area and not one inside it", async () => {
    expect((await run(c)).v.facts.flags.out_of_service_area).toBeUndefined();
    expect((await run(c, { zip: "10001" })).v.facts.flags.out_of_service_area).toBe(true);
  });
});

describe("lookup results", () => {
  it("become derived facts, and no results change nothing", async () => {
    const { compiled, v } = await run(withChecks({ email: ["email_mx"] }), { email: "sam@example.com" });
    expect(withCheckResults(compiled, v, [])).toBe(v);
    const r = withCheckResults(compiled, v, [{ check: "email_mx", field: "email", result: "fail" }]);
    expect(r.facts.derived.emailMx).toBe("fail");
    expect(r.status).toBe("valid");
  });

  it("a disposable verdict follows the campaign's policy", async () => {
    const results = [{ check: "email_disposable" as const, field: "email", result: "fail" as const }];
    for (const [policy, status] of [["reject", "rejected"], ["flag", "valid"]] as const) {
      const { compiled, v } = await run(withChecks({ email: ["email_disposable"] }, (c) => (c.antiAbuse.disposableEmail = policy)), { email: "sam@example.com" });
      const r = withCheckResults(compiled, v, results);
      expect(r.status).toBe(status);
      expect(r.facts.flags.disposable_email).toBe(true);
    }
  });
});
