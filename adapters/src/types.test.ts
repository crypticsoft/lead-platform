import { describe, expect, it } from "vitest";
import { FacetSchema } from "@lead-platform/contracts";
import type { DestinationAdapter } from "./types.js";

describe("DestinationAdapter contract", () => {
  it("can be implemented with map and deliver", async () => {
    const d: DestinationAdapter = {
      id: "noop",
      facet: FacetSchema.parse({ adapterId: "noop", kind: "destination", title: "No-op" }),
      map: (lead) => lead,
      deliver: async () => ({ ok: true }),
    };
    const ctx = { idempotencyKey: "k", fetch: async () => { throw new Error("unused"); }, now: () => 0 };
    expect(await d.deliver(d.map({} as never, {}), ctx, {})).toEqual({ ok: true });
  });
});
