import { describe, expect, it } from "vitest";
import {
  areaCode, classifyInbound, clockSeconds, consentChannels, emergencyExempt, evaluate, helpText, isEmergency, quietHoursEnd,
  quietHoursEndInAll, recipientZones, renderTemplate, replyWindowOpen, scrub, stableKeyParts, startText, zipTimezone, type ConsentRow,
} from "../src/index.js";

// Ported from lgas core/tests/test_engagement_gate.py and test_engagement_zones.py (pure parts). Window 20:00-08:00.
const START = clockSeconds("20:00");
const END = clockSeconds("08:00");
const z = (s: string) => Date.parse(`${s}Z`);
const PHX = "America/Phoenix", NY = "America/New_York", LA = "America/Los_Angeles";

function verdict(o: { channel?: "sms" | "email" | "call"; recipient?: boolean; consents?: boolean[]; suppressed?: boolean; now?: string; tz?: string; start?: number; end?: number; zones?: string[] } = {}) {
  const rows: ConsentRow[] = (o.consents ?? [true]).map((granted, i) => ({ granted, at: z("2026-01-01T00:00:00") + i * 86_400_000 }));
  return evaluate({
    channel: o.channel ?? "sms", hasRecipient: o.recipient ?? true, consents: rows, suppressed: o.suppressed ?? false, now: z(o.now ?? "2026-07-14T18:00:00"),
    tz: o.tz ?? "UTC", quietStart: o.start ?? START, quietEnd: o.end ?? END, recipientTzs: o.zones ?? [],
  });
}

describe("send gate: verdicts and their order", () => {
  it("is clear when every gate passes", () => expect(verdict()).toEqual({ status: "pending" }));
  it("no recipient blocks first, whatever else is wrong", () => expect(verdict({ recipient: false, consents: [], suppressed: true, now: "2026-07-14T23:00:00" })).toEqual({ status: "blocked", reason: "no_recipient" }));
  it("no consent row is no consent", () => expect(verdict({ consents: [] }).reason).toBe("no_consent"));
  it("a later revocation blocks", () => expect(verdict({ consents: [true, false] }).reason).toBe("no_consent"));
  it("a re-grant after a revocation clears", () => expect(verdict({ consents: [true, false, true] }).status).toBe("pending"));
  it("consent is checked before suppression and quiet hours", () => expect(verdict({ consents: [], suppressed: true, now: "2026-07-14T23:00:00" }).reason).toBe("no_consent"));
  it("suppression blocks before quiet hours", () => expect(verdict({ suppressed: true, now: "2026-07-14T23:00:00" })).toEqual({ status: "blocked", reason: "suppressed" }));
  it("quiet hours defer to the end of the window (evening ends tomorrow morning)", () => {
    const v = verdict({ now: "2026-07-14T23:30:00" });
    expect([v.status, v.reason, v.deferUntil]).toEqual(["deferred", "quiet_hours", z("2026-07-15T08:00:00")]);
  });
  it("after midnight the window ends the same day", () => expect(verdict({ now: "2026-07-15T03:00:00" }).deferUntil).toBe(z("2026-07-15T08:00:00")));
  it.each([["2026-07-14T07:59:59", true], ["2026-07-14T08:00:00", false], ["2026-07-14T19:59:59", false], ["2026-07-14T20:00:00", true]])("window edges are start-inclusive, end-exclusive: %s", (now, quiet) => {
    expect(verdict({ now }).status === "deferred").toBe(quiet);
  });
  it("a window that does not cross midnight", () => {
    const w = { start: clockSeconds("13:00"), end: clockSeconds("15:00") };
    expect(verdict({ now: "2026-07-14T13:30:00", ...w }).deferUntil).toBe(z("2026-07-14T15:00:00"));
    expect(verdict({ now: "2026-07-14T23:30:00", ...w }).status).toBe("pending");
  });
  it("equal start and end means no quiet hours", () => expect(verdict({ now: "2026-07-14T23:30:00", start: clockSeconds("08:00"), end: clockSeconds("08:00") }).status).toBe("pending"));
  it("a call is gated like an sms", () => {
    expect(verdict({ channel: "call", consents: [] }).reason).toBe("no_consent");
    expect(verdict({ channel: "call", now: "2026-07-14T23:30:00" }).reason).toBe("quiet_hours");
  });
  it("email skips consent and quiet hours, but not suppression", () => {
    expect(verdict({ channel: "email", consents: [], now: "2026-07-14T23:30:00" }).status).toBe("pending");
    expect(verdict({ channel: "email", consents: [], suppressed: true, now: "2026-07-14T23:30:00" })).toEqual({ status: "blocked", reason: "suppressed" });
    expect(verdict({ channel: "email", recipient: false }).reason).toBe("no_recipient");
  });
  it("an exemption skips quiet hours only", () => {
    const base = { channel: "sms" as const, hasRecipient: true, consents: [{ granted: true, at: 1 }], suppressed: false, now: z("2026-07-14T23:30:00"), tz: "UTC", quietStart: START, quietEnd: END, quietHoursExempt: true, exemption: "reply_window" as const };
    expect(evaluate(base)).toEqual({ status: "pending", exemption: "reply_window" });
    expect(evaluate({ ...base, consents: [] }).reason).toBe("no_consent");
    expect(evaluate({ ...base, suppressed: true }).reason).toBe("suppressed");
  });
});

describe("quiet hours across time zones and DST", () => {
  // US DST began Sunday 2026-03-08 02:00 local (America/New_York); Arizona never changes.
  it.each([
    [NY, "2026-03-08T03:00:00", "2026-03-08T12:00:00"], // 22:00 EST Sat -> 08:00 EDT: the window ends an hour earlier in UTC
    [PHX, "2026-03-08T05:00:00", "2026-03-08T15:00:00"],
    [NY, "2026-03-08T06:00:00", "2026-03-08T12:00:00"],
    [NY, "2026-11-01T02:00:00", "2026-11-01T13:00:00"], // fall back
    [PHX, "2026-11-01T05:00:00", "2026-11-01T15:00:00"],
    [NY, "2026-07-15T02:00:00", "2026-07-15T12:00:00"],
    [PHX, "2026-07-15T05:00:00", "2026-07-15T15:00:00"],
  ])("%s at %s ends %s", (tz, now, expected) => {
    expect(quietHoursEnd(z(now), tz, START, END)).toBe(z(expected));
    expect(verdict({ now, tz }).deferUntil).toBe(z(expected));
  });
  it("Phoenix and a DST zone agree in summer and diverge in winter", () => {
    expect(quietHoursEnd(z("2026-03-07T06:00:00"), PHX, START, END)).toBe(z("2026-03-07T15:00:00"));
    expect(quietHoursEnd(z("2026-03-07T08:00:00"), LA, START, END)).toBe(z("2026-03-07T16:00:00"));
    expect(quietHoursEnd(z("2026-03-09T08:00:00"), LA, START, END)).toBe(z("2026-03-09T15:00:00"));
  });
  it("is judged in the zone, not in UTC", () => {
    expect(verdict({ now: "2026-07-14T03:00:00", tz: "Asia/Tokyo" }).status).toBe("pending");
    expect(verdict({ now: "2026-07-14T03:00:00", tz: PHX }).status).toBe("deferred");
  });
});

describe("recipient zones", () => {
  it.each([["+16235550101", "623"], ["6235550101", "623"], ["16235550101", "623"], ["(212) 555-0100", "212"], ["+447700900123", undefined], ["+1623555", undefined], [undefined, undefined]])("area code of %s", (phone, npa) => {
    expect(areaCode(phone)).toBe(npa);
  });
  it("ZIP first, then area code", () => {
    expect(recipientZones("85326", "+16235550101")).toEqual([PHX]);
    expect(recipientZones("85326", "+12125550100")).toEqual([PHX]); // a known ZIP decides, whatever the number
    expect(recipientZones(undefined, "+12125550100")).toEqual([NY]);
    expect(recipientZones("10001", "+12125550100")).toEqual([NY]); // ZIP outside the table: the area code
    expect(recipientZones(undefined, "+18505550100")).toEqual(["America/Chicago", NY]); // 850 spans two zones
  });
  it("the tenant's own ZIP map comes first", () => expect(recipientZones("10001", "+12125550100", { "10001": LA })).toEqual([LA]));
  it("nothing known is empty, so the tenant zone applies", () => {
    expect(recipientZones(undefined, undefined)).toEqual([]);
    expect(recipientZones("10001", "+18005550100")).toEqual([]);
    expect(recipientZones(undefined, "+447700900123")).toEqual([]);
  });
  it("an exact ZIP wins over a prefix", () => expect(zipTimezone("85326")).toBe(PHX));
});

describe("the gate in the recipient's zone", () => {
  it("a recipient east of the tenant is deferred until their morning", () => {
    const v = verdict({ now: "2026-07-15T02:30:00", tz: PHX, zones: [NY] }); // 19:30 Phoenix, 22:30 New York
    expect([v.status, v.deferUntil]).toEqual(["deferred", z("2026-07-15T12:00:00")]);
    expect(verdict({ now: "2026-07-15T02:30:00", tz: PHX }).status).toBe("pending");
  });
  it("a recipient west of the tenant is deferred until their morning", () => {
    expect(verdict({ now: "2026-07-15T13:30:00", tz: NY, zones: [LA] }).deferUntil).toBe(z("2026-07-15T15:00:00"));
  });
  it("the recipient's zone can allow what the tenant zone would defer", () => expect(verdict({ now: "2026-07-15T01:30:00", tz: NY, zones: [PHX] }).status).toBe("pending"));
  it("no recipient zone falls back to the tenant zone", () => expect(verdict({ now: "2026-07-15T03:30:00", tz: PHX }).deferUntil).toBe(z("2026-07-15T15:00:00")));
  it("two zones wait until both are open", () => {
    expect(verdict({ now: "2026-07-15T02:30:00", tz: PHX, zones: [NY, PHX] }).deferUntil).toBe(z("2026-07-15T15:00:00"));
    expect(verdict({ now: "2026-07-15T21:00:00", tz: PHX, zones: [NY, PHX] }).status).toBe("pending");
    expect(verdict({ now: "2026-07-15T00:30:00", tz: PHX, zones: [PHX, NY] }).status).toBe("deferred");
  });
  it("zones with no common open hour stay deferred and terminate", () => {
    const t0 = z("2026-07-15T12:00:00");
    const until = quietHoursEndInAll(t0, [NY, "Asia/Tokyo"], clockSeconds("18:00"), clockSeconds("10:00"));
    expect(until).toBeGreaterThan(t0);
    expect(until).toBeLessThanOrEqual(t0 + 2 * 86_400_000);
  });
});

describe("exemptions", () => {
  const base = { approved: true, step: "speed-to-lead:sms", channel: "sms" as const, receivedAt: 1_000_000, now: 1_000_000 + 120_000, emergency: true };
  it("emergency: designated tenant, first sms step, fresh request, emergency lead", () => expect(emergencyExempt(base)).toBe(true));
  it.each([
    ["not designated", { approved: false }], ["another step", { step: "requalify:sms" }], ["email", { channel: "email" as const }],
    ["older than 15 minutes", { now: 1_000_000 + 15 * 60_000 + 1 }], ["a request from the future", { now: 999_999 }], ["not an emergency", { emergency: false }],
  ])("not exempt: %s", (_n, o) => expect(emergencyExempt({ ...base, ...o })).toBe(false));
  it("emergency is the stated service or an urgency factor of 1", () => {
    expect(isEmergency({ serviceInterest: "Emergency" })).toBe(true);
    expect(isEmergency({ urgencyFactorValue: 1 })).toBe(true);
    expect(isEmergency({ serviceInterest: "tune-up", urgencyFactorValue: 3 })).toBe(false);
  });
  it("reply window: within N minutes after the latest inbound, never before", () => {
    expect(replyWindowOpen(1000, 1000 + 60_000, 5)).toBe(true);
    expect(replyWindowOpen(1000, 1000 + 6 * 60_000, 5)).toBe(false);
    expect(replyWindowOpen(1000, 999, 5)).toBe(false);
    expect(replyWindowOpen(undefined, 1000, 5)).toBe(false);
    expect(replyWindowOpen(1000, 2000, 0)).toBe(false);
  });
});

describe("inbound keywords and texts", () => {
  it.each([["STOP", "stop"], [" stopall ", "stop"], ["Unsubscribe", "stop"], ["cancel", "stop"], ["END", "stop"], ["quit", "stop"], ["HELP", "help"], ["info", "help"], ["START", "start"], ["unstop", "start"], ["please stop", "reply"], ["stop it", "reply"], ["yes", "reply"]])("%s is %s", (b, k) => {
    expect(classifyInbound(b)).toBe(k);
  });
  it("help and start texts say who, cost and how to stop", () => {
    expect(helpText("Acme HVAC", "+16235550100")).toBe("Acme HVAC: texts about your service request. For help reply here or call (623) 555-0100. Msg & data rates may apply. Reply STOP to opt out.");
    expect(startText("Acme HVAC")).toContain("Reply HELP for help, STOP to opt out.");
  });
});

describe("message helpers", () => {
  it("key parts must be stable ids", () => {
    expect(stableKeyParts("t1", "11111111-1111-4111-8111-111111111111", "speed-to-lead:sms")).toBe("t1|11111111-1111-4111-8111-111111111111|speed-to-lead:sms");
    for (const bad of ["a@b.com", "2026-07-14T10:00", "+1 (623) 555-0100", ""]) expect(() => stableKeyParts("t", bad)).toThrow(/not a stable id/);
  });
  it("scrub removes every contact value and caps the length", () => {
    expect(scrub("failed for +16235550101 and pat@example.com", ["+16235550101", "pat@example.com"])).toBe("failed for [redacted] and [redacted]");
    expect(scrub("x".repeat(500), [])).toHaveLength(300);
    expect(scrub("ab ab", ["ab"])).toBe("ab ab"); // under 3 characters is not a secret
  });
  it("consent channels come from the requirement, not from loose purposes", () => {
    expect(consentChannels({ purpose: "sms" })).toEqual(["sms"]);
    expect(consentChannels({ purpose: "call" })).toEqual(["call"]);
    expect(consentChannels({ purpose: "contact" })).toEqual([]);
    expect(consentChannels({ purpose: "marketing" })).toEqual([]);
    expect(consentChannels({ purpose: "contact", channels: ["sms", "email"] })).toEqual(["sms", "email"]);
  });
  it("renders {{placeholders}}, empty when missing", () => expect(renderTemplate("Hi {{ first }}, {{a.b}}{{nope}}!", { first: "Pat", a: { b: "ok" } })).toBe("Hi Pat, ok!"));
});
