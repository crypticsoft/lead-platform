import { FacetSchema, type DestinationAdapter, type LeadExport } from "@lead-platform/contracts";
import { maskEmail, maskPhone } from "../lib/util.js";

export interface LogConfig { redact?: boolean }

/** Writes each lead to stdout. Contact fields are masked unless `redact: false`. Useful while wiring things up. */
export const logDestination: DestinationAdapter<LogConfig, LeadExport> = {
  id: "log",
  facet: FacetSchema.parse({ adapterId: "log", kind: "destination", title: "Log to stdout", probes: [{ id: "config", summary: "Always green", effect: "read" }] }),
  map: (lead, cfg) => {
    if (cfg.redact === false) return lead;
    const fields = Object.fromEntries(Object.entries(lead.fields).map(([k, v]) => [k, /email/i.test(k) ? maskEmail(v) : /phone/i.test(k) ? maskPhone(v) : v]));
    return { ...lead, fields };
  },
  async deliver(payload, ctx) {
    process.stdout.write(`${JSON.stringify({ level: "info", time: new Date(ctx.now()).toISOString(), msg: "destination.log", lead: payload })}\n`);
    return { ok: true };
  },
  probes: { config: async () => ({ green: true }) },
};
