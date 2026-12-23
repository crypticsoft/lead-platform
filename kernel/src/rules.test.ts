import { describe, expect, it } from "vitest";
import { compile, evalCondition, normalizeFacts, qualify } from "./index.js";

const base = {
  "t@1": {
    id: "t@1",
    params: { cap: 10 },
    scoring: {
      combine: "points",
      terms: [{ id: "a", cases: [{ when: { budget: { gte: 100 } }, value: 60 }], default: 10 }],
      adjustments: [{ id: "ref", when: { source: { contains: "referral" } }, value: 5 }],
    },
    tiers: { ladder: [{ tier: "hot", min: 60 }], floor: 0 },
    routing: [{ id: "all", kind: "nurture", queue: "q" }],
  },
};

describe("rule language", () => {
  it("points combine adds adjustments and clamps to 0-100", () => {
    const c = compile("t@1", base);
    expect(qualify(c, normalizeFacts({ budget: 500, source: "Referral" })).score).toBe(65);
    expect(qualify(c, normalizeFacts({ budget: 500, source: "Referral" })).tier).toBe("hot");
    expect(qualify(c, normalizeFacts({})).score).toBe(10);
  });
  it("an overlay may only change declared parameters", () => {
    expect(() => compile("t@1", base, { cap: 20 })).not.toThrow();
    expect(() => compile("t@1", base, { sneaky: 1 })).toThrow(/declared parameters/);
  });
  it("rejects unknown operators and unknown parameter references", () => {
    const bad = { "t@1": { ...base["t@1"], routing: [{ id: "x", when: { a: { regex: "x" } }, kind: "k", queue: "q" }] } };
    expect(() => compile("t@1", bad)).toThrow(/unknown operator/);
    const ref = { "t@1": { ...base["t@1"], tiers: { ladder: [{ tier: "hot", min: "$params.nope" }], floor: 0 } } };
    expect(() => compile("t@1", ref)).toThrow(/unknown parameter/);
  });
  it("a missing fact or empty list never trips not_in", () => {
    expect(evalCondition({ zip: { not_in: ["1"] } }, {})).toBe(false);
    expect(evalCondition({ zip: { not_in: [] } }, { zip: "9" })).toBe(false);
    expect(evalCondition({ zip: { not_in: ["1"] } }, { zip: "9" })).toBe(true);
  });
  it("is deterministic and fingerprints parameters", () => {
    const a = compile("t@1", base);
    expect(compile("t@1", base).paramsHash).toBe(a.paramsHash);
    expect(compile("t@1", base, { cap: 11 }).paramsHash).not.toBe(a.paramsHash);
  });
});
