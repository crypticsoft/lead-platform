import { describe, expect, it } from "vitest";
import { OutcomeSchema } from "./outcome.js";

describe("OutcomeSchema", () => {
  it("accepts success and retryable failure", () => {
    expect(OutcomeSchema.safeParse({ ok: true, remoteId: "42" }).success).toBe(true);
    expect(OutcomeSchema.safeParse({ ok: false, retry: true, retryAfterMs: 1000, error: "429" }).success).toBe(true);
  });
  it("rejects a failure with no retry decision", () => {
    expect(OutcomeSchema.safeParse({ ok: false, error: "boom" }).success).toBe(false);
  });
});
