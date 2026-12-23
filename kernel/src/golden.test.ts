import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { compile, normalizeFacts, qualify, type Params } from "./index.js";

const root = new URL("../../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");

const registry = Object.fromEntries(
  ["generic@1", "hvac@1", "plumbing@1"].map((id) => [id, parse(read(`packs/${id}/scoring.yaml`))]),
);

// Verticals without a pack yet: generic plus the Python core's built-in threshold preset.
const PRESET_THRESHOLDS: Record<string, Params> = {
  electrical: { hot: 79, warm: 60, cool: 36, rejected: 0 },
  roofing: { hot: 74, warm: 56, cool: 34, rejected: 0 },
  pest_control: { hot: 70, warm: 52, cool: 32, rejected: 0 },
};
const WEIGHT_KEYS: Record<string, string> = {
  serviceTypeMatch: "serviceType", locationMatch: "location", budgetFit: "budget",
  urgencyLevel: "urgency", customerHistory: "history", sourceBonus: "source",
};

interface GoldenCase {
  id: string;
  vertical: string;
  serviceAreaZips: string[];
  lead: Record<string, unknown> & { customFields?: Record<string, unknown> };
  calibration?: { weights?: Record<string, number>; thresholds?: Record<string, number> };
  target: {
    score: number; tier: string; hardRule: string | null; recurringServiceCandidate: boolean;
    route: { kind: string; queue: string; requiresManualReview: boolean };
    reasons: string[]; breakdown: Record<string, number>;
  };
}
const golden = JSON.parse(read("contracts/fixtures/qualification-target.json")).cases as GoldenCase[];

function run(c: GoldenCase) {
  const specId = c.vertical === "hvac" || c.vertical === "plumbing" ? `${c.vertical}@1` : "generic@1";
  const overlay: Params = { serviceArea: c.serviceAreaZips };
  const thresholds = { ...(PRESET_THRESHOLDS[c.vertical] ?? {}), ...(c.calibration?.thresholds ?? {}) };
  if (Object.keys(thresholds).length) overlay.thresholds = thresholds;
  if (c.calibration?.weights) {
    overlay.weights = Object.fromEntries(
      Object.entries(c.calibration.weights).map(([k, v]) => [WEIGHT_KEYS[k]!, Math.round(v * 100)]),
    );
  }
  const { customFields, ...top } = c.lead;
  return qualify(compile(specId, registry, overlay), normalizeFacts({ ...top, ...customFields }));
}

// Exact ties the Python core's float arithmetic rounds down (37.49999... for 4125/110 = 37.5). The kernel's integer
// arithmetic rounds half up, as Math.round was meant to. Each value is checked against exact integer math below.
const FLOAT_TIE_DEVIATIONS: Record<string, { python: number; kernel: number }> = {
  "calibration:requalify-band": { python: 37, kernel: 38 },
  "calibration:rejected-threshold": { python: 37, kernel: 38 },
};

describe("kernel reproduces the lgas Python core (qualification, all fixes on)", () => {
  it("has the 78 shared cases", () => expect(golden).toHaveLength(78));

  it.each(golden.map((c) => [c.id, c] as const))("%s", (_id, c) => {
    const r = run(c);
    const t = c.target;
    expect({ tier: r.tier, hardRule: r.hardRule, route: { kind: r.route.kind, queue: r.route.queue, requiresManualReview: r.route.requiresManualReview } })
      .toEqual({ tier: t.tier, hardRule: t.hardRule, route: t.route });
    expect(r.reasons).toEqual(t.reasons);
    expect(Object.fromEntries(r.terms.map((x) => [x.id, x.value / 100]))).toEqual(t.breakdown);
    expect(r.flags.recurringServiceCandidate).toBe(t.recurringServiceCandidate);
    const dev = FLOAT_TIE_DEVIATIONS[c.id];
    if (dev) {
      expect(t.score).toBe(dev.python);
      expect(r.score).toBe(dev.kernel);
      // exact check: weighted sum / total weight is a .5 tie, so half up is the kernel's answer
      const num = r.terms.reduce((s, x) => s + x.weight * x.value, 0);
      const den = r.terms.reduce((s, x) => s + x.weight, 0);
      expect((2 * num) % (2 * den)).toBe(den);
      expect(Math.floor(num / den) + 1).toBe(dev.kernel);
    } else {
      expect(r.score).toBe(t.score);
    }
  });
});

// The packs' own golden leads, scored through the campaign's field mapping (zip, service_interest, message, budget).
interface PackLead {
  id: string;
  input: { source: string; fields: Record<string, unknown> };
  expected: { intake: string; target?: { score: number; tier: string; route: string; rule?: string; recurringServiceCandidate?: boolean } };
}
describe.each(["hvac", "plumbing"])("%s@1 pack golden leads", (vertical) => {
  const leads = (JSON.parse(read(`packs/${vertical}@1/fixtures/leads.json`)).leads as PackLead[]).filter(
    (l) => l.expected.intake === "created" && l.expected.target,
  );
  it.each(leads.map((l) => [l.id, l] as const))("%s", (_id, l) => {
    const f = l.input.fields;
    const r = qualify(
      compile(`${vertical}@1`, registry),
      normalizeFacts({
        source: l.input.source, serviceInterest: f.service_interest, budget: f.budget, message: f.message,
        zip: f.zip, customerType: f.customer_type, propertyAge: f.property_age_years,
      }),
    );
    const t = l.expected.target!;
    expect({ score: r.score, tier: r.tier, route: r.route.kind, rule: r.hardRule ?? undefined }).toEqual({
      score: t.score, tier: t.tier, route: t.route, rule: t.rule,
    });
    if (t.recurringServiceCandidate !== undefined) expect(r.flags.recurringServiceCandidate).toBe(t.recurringServiceCandidate);
  });
});
