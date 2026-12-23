import { FacetSchema, type DestinationAdapter, type LeadExport } from "@lead-platform/contracts";
import { classify } from "../delivery/core.js";

export interface MockConfig {
  /** Fail the next n deliveries with `failStatus`. */
  failTimes?: number;
  failStatus?: number;
  latencyMs?: number;
  /** Every delivered lead lands here (tests and dry runs). */
  sink?: { lead: LeadExport; idempotencyKey: string }[];
}

const remaining = new WeakMap<object, number>();

/** Records deliveries in memory and can be told to fail. For tests and dry runs. */
export const mockDestination: DestinationAdapter<MockConfig, LeadExport> = {
  id: "mock",
  facet: FacetSchema.parse({ adapterId: "mock", kind: "destination", title: "In-memory mock", probes: [{ id: "config", summary: "Always green", effect: "read" }] }),
  map: (lead) => lead,
  async deliver(lead, ctx, cfg) {
    if (cfg.latencyMs) await new Promise((r) => setTimeout(r, cfg.latencyMs));
    const left = remaining.get(cfg) ?? cfg.failTimes ?? 0;
    if (left > 0) {
      remaining.set(cfg, left - 1);
      return classify(cfg.failStatus ?? 503, null, ctx.now());
    }
    remaining.set(cfg, 0);
    cfg.sink?.push({ lead, idempotencyKey: ctx.idempotencyKey });
    return { ok: true };
  },
  probes: { config: async () => ({ green: true }) },
};
