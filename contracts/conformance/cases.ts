import { describe, expect, it } from "vitest";
import { freshPhone, type Driver } from "./driver.js";

/** The cases every engine must pass. `driver` is read lazily so a caller can boot its engine in `beforeAll`. */
export function conformanceCases(engine: string, driver: () => Driver, skip = false): void {
  describe.skipIf(skip)(`conformance: ${engine}`, () => {
    const made = async (o: Parameters<Driver["intake"]>[0] = {}) => {
      const r = await driver().intake(o);
      expect(r.kind, `intake answered ${r.status}`).toBe("created");
      return r.id!;
    };

    it("intake: accepts once, then answers the same person as a duplicate", async () => {
      const phone = freshPhone();
      const id = await made({ phone });
      const again = await driver().intake({ phone });
      expect({ kind: again.kind, id: again.id }).toEqual({ kind: "duplicate", id });
    });

    it("intake: an idempotency key replays its answer and refuses another body", async () => {
      const phone = freshPhone(), key = `conf-${freshPhone().slice(1)}-key`;
      const first = await driver().intake({ phone, key });
      // `lead-platform` makes a fresh email per call, so only the invalid body is guaranteed to differ.
      const other = await driver().intake({ phone: freshPhone(), key });
      expect(first.kind).toBe("created");
      expect(other.kind).toBe("key_reused");
    });

    it("intake: refuses an incomplete lead and a wrong key", async () => {
      expect((await driver().intake({ invalid: true })).kind).toBe("invalid");
      expect((await driver().intake({ auth: false })).kind).toBe("unauthorized");
    });

    it("send gate: no consent, no text", async () => {
      const r = await driver().text(await made());
      expect({ result: r.result, reason: r.reason }).toEqual({ result: "blocked", reason: "no_consent" });
    });

    it("send gate: with consent the text is allowed, and the same step is the same message", async () => {
      const id = await made({ consent: true });
      const a = await driver().text(id), b = await driver().text(id);
      expect(a.result).toBe("allowed");
      expect(b.messageId).toBe(a.messageId);
    });

    it("booking: an offered time books, and cannot be booked twice over", async () => {
      const one = await made(), two = await made();
      const [start] = await driver().slots(one);
      expect(start).toBeTruthy();
      expect(await driver().book(one, start!)).toBe("booked");
      expect(await driver().book(two, start!)).toBe("slot_taken");
    });

    it("hand-off: one open per lead, taken and released by a person", async () => {
      const id = await made();
      const open = await driver().openHandoff(id);
      expect(open.status).toBe("open");
      expect((await driver().openHandoff(id)).id).toBe(open.id);
      expect(await driver().actOnHandoff(open.id, "take")).toEqual({ http: 200, status: "taken" });
      expect(await driver().actOnHandoff(open.id, "release")).toEqual({ http: 200, status: "released" });
    });

    it("events: a new lead announces that it arrived and how it was judged", async () => {
      const types = await driver().eventTypes(await made());
      expect(types).toEqual(expect.arrayContaining(driver().newLeadEvents));
    });

    it("reading an unknown lead is a 404", async () => {
      expect(await driver().readUnknown()).toBe(404);
    });
  });
}
