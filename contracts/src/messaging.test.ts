import { describe, expect, it } from "vitest";
import { maskContact } from "./messaging.js";

// Ported from lgas core/tests/test_notifiers.py: what a log line may show of a contact.
describe("maskContact", () => {
  it("shows that a value was there, never the value", () => {
    expect(maskContact({ firstName: "Pat", phone: "+15125550142", email: "pat@example.com", unsubscribeUrl: "https://leads.test/v1/unsubscribe/u1.abc.def" })).toEqual({
      firstName: "P…", phone: "…0142", email: "p…@example.com", unsubscribeUrl: "https://leads.test/…",
    });
  });
  it("skips empty values and copes with odd ones", () => {
    expect(maskContact({ phone: "" })).toEqual({});
    expect(maskContact({ phone: "12" })).toEqual({ phone: "…" });
    expect(maskContact({ email: "@example.com" })).toEqual({ email: "…@example.com" });
    expect(maskContact({ unsubscribeUrl: "not a url" })).toEqual({ unsubscribeUrl: "…" });
  });
});
