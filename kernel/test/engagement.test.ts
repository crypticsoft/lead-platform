import { describe, expect, it } from "vitest";
import { SequenceDefSchema, type SequenceDef } from "@lead-platform/contracts";
import { checkSla, DEFAULT_SLA_MINUTES, nextSequenceStep, parseDuration, sequenceRef, slaDueAt, slaTier, stepDueAt, stopsSequence } from "../src/index.js";

const MIN = 60_000;
const def = (steps: SequenceDef["steps"], stopOn: SequenceDef["stopOn"] = ["replied"]): SequenceDef => SequenceDefSchema.parse({ key: "seq-a", version: 1, name: "A", purpose: "nurture", stopOn, steps });
const after = (id: string, d: string) => ({ id, wait: { after: d }, channel: "sms" as const, template: "t-one" });
const before = (id: string, d: string) => ({ id, wait: { before: d, anchor: "appointment.start" as const }, channel: "sms" as const, template: "t-one" });

describe("durations and sequence steps (ported from lgas-workflows run-sequence)", () => {
  it("reads ISO durations in days, hours and minutes", () => {
    expect(parseDuration("P1D")).toBe(1440 * MIN);
    expect(parseDuration("PT4H")).toBe(240 * MIN);
    expect(parseDuration("P2DT30M")).toBe((2880 + 30) * MIN);
    for (const bad of ["P", "PT", "1D", "P1W", "PT1S", ""]) expect(() => parseDuration(bad)).toThrow();
  });
  it("counts `after` from the cursor and `before` from the anchor", () => {
    expect(stepDueAt(after("a", "PT1H"), 1000)).toEqual({ at: 1000 + 60 * MIN, anchored: false });
    expect(stepDueAt(before("b", "P1D"), 0, { "appointment.start": "2025-12-20T10:00:00Z" })).toEqual({ at: Date.parse("2025-12-19T10:00:00Z"), anchored: true });
    expect(() => stepDueAt(before("b", "P1D"), 0)).toThrow(/needs anchor/);
  });
  it("runs `after` steps late rather than skipping them, and skips anchored steps whose time has gone by", () => {
    const d = def([after("a", "PT1H"), after("b", "PT1H")]);
    expect(nextSequenceStep(d, 0, 0, 10 * 60 * MIN)).toEqual({ skipped: [], next: { index: 0, at: 60 * MIN } }); // due long ago: still sent
    const r = def([before("day", "P1D"), before("two-h", "PT2H"), before("ten", "PT10M")]);
    const anchors = { "appointment.start": new Date(3 * 60 * MIN).toISOString() }; // the visit is 3 h away
    const n = nextSequenceStep(r, 0, 0, 0, anchors);
    expect(n.skipped).toEqual([0]); // "a day before" is already past
    expect(n.next).toEqual({ index: 1, at: 60 * MIN });
    expect(nextSequenceStep(r, 2, 0, 3 * 60 * MIN, anchors)).toEqual({ skipped: [2], next: null });
  });
  it("a reply always stops; other reasons only when the sequence says so; references read key@version", () => {
    const d = def([after("a", "PT1H")], ["replied", "booked"]);
    expect(stopsSequence(d, "replied")).toBe(true);
    expect(stopsSequence(d, "booked")).toBe(true);
    expect(stopsSequence(d, "unsubscribed")).toBe(false);
    expect(sequenceRef(d)).toBe("seq-a@1");
    expect(SequenceDefSchema.safeParse({ ...d, stopOn: ["booked"] }).success).toBe(false);
  });
});

describe("SLA ladder (ported from lgas escalate / reassign and the workflows' sla-watch, sla-breached)", () => {
  const facts = { phase: "due" as const, taskOpen: true, heldByPerson: false, escalated: false, reassigned: false, assignee: "u1", defaultAssignee: "u2", fallbackAssignee: "queue:lead-manual-review" };
  it("due times by tier; an unscored lead counts as cool", () => {
    expect(slaDueAt("hot", 0)).toBe(5 * MIN);
    expect(slaDueAt("warm", 0)).toBe(60 * MIN);
    expect(slaDueAt(undefined, 0)).toBe(DEFAULT_SLA_MINUTES.cool * MIN);
    expect(slaTier("rejected")).toBe("cool");
  });
  it("escalates an open task once, and never a closed one or a hand-off a person took", () => {
    expect(checkSla(facts)).toEqual({ action: "escalate" });
    expect(checkSla({ ...facts, escalated: true })).toEqual({ action: "none", reason: "already_escalated" });
    expect(checkSla({ ...facts, taskOpen: false })).toEqual({ action: "none", reason: "done" });
    expect(checkSla({ ...facts, heldByPerson: true })).toEqual({ action: "none", reason: "held_by_person" });
  });
  it("after the grace period an open task goes to the default assignee, or the fallback when that is who let it lapse, once", () => {
    const g = { ...facts, phase: "grace" as const, escalated: true };
    expect(checkSla(g)).toEqual({ action: "reassign", to: "u2" });
    expect(checkSla({ ...g, defaultAssignee: "u1" })).toEqual({ action: "reassign", to: "queue:lead-manual-review" });
    expect(checkSla({ ...g, defaultAssignee: null })).toEqual({ action: "reassign", to: "queue:lead-manual-review" });
    expect(checkSla({ ...g, reassigned: true })).toEqual({ action: "none", reason: "already_reassigned" });
    expect(checkSla({ ...g, escalated: false })).toEqual({ action: "none", reason: "not_escalated" });
    expect(checkSla({ ...g, taskOpen: false })).toEqual({ action: "none", reason: "done" });
  });
});
