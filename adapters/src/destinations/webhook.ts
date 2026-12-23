import { z } from "zod";
import { FacetSchema, type DestinationAdapter, type LeadExport } from "@lead-platform/contracts";
import { postJson } from "../delivery/core.js";

const WebhookConfig = z.looseObject({
  url: z.url({ protocol: /^https?$/ }),
  method: z.enum(["POST", "PUT", "PATCH"]).default("POST"),
  /** Signs every request with Standard Webhooks headers. Recommended for anything you control. */
  secret: z.string().min(16).optional(),
  headers: z.record(z.string(), z.string()).default({}),
});
export type WebhookConfig = z.input<typeof WebhookConfig>;
export interface WebhookPayload { event: string; data: LeadExport }

/** The generic destination: one HTTP request per lead, the whole lead export as JSON, signed when a secret is set. */
export const webhookDestination: DestinationAdapter<WebhookConfig, WebhookPayload> = {
  id: "webhook",
  facet: FacetSchema.parse({
    adapterId: "webhook", kind: "destination", title: "Signed webhook",
    needs: [
      { id: "url", summary: "HTTPS endpoint that accepts POST" },
      { id: "secret", summary: "whsec_ secret shared with the receiver (optional, recommended)", secret: true },
    ],
    setup: [{ id: "send_test", summary: "Send a signed test event", probe: "signed_ping" }, { id: "check_url", summary: "Check the URL is well formed", probe: "config" }],
    probes: [
      { id: "config", summary: "Validate the configuration; no network", effect: "read" },
      { id: "signed_ping", summary: "POST a signed test event and expect 2xx", effect: "write" },
    ],
  }),
  validate: (cfg) => {
    const r = WebhookConfig.safeParse(cfg);
    return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`);
  },
  map: (lead) => ({ event: "lead.created", data: lead }),
  async deliver(payload, ctx, raw) {
    const cfg = WebhookConfig.parse(raw);
    const { body: _b, ...outcome } = await postJson(cfg.url, payload, ctx, { method: cfg.method, headers: cfg.headers, ...(cfg.secret ? { signingSecret: cfg.secret } : {}) });
    return outcome;
  },
  async suppress(s, ctx, raw) {
    const cfg = WebhookConfig.parse(raw);
    const { body: _b, ...outcome } = await postJson(cfg.url, { event: `suppression.${s.action}`, data: s }, ctx, { method: cfg.method, headers: cfg.headers, ...(cfg.secret ? { signingSecret: cfg.secret } : {}) });
    return outcome;
  },
  async erase(e, ctx, raw) {
    const cfg = WebhookConfig.parse(raw);
    const { body: _b, ...outcome } = await postJson(cfg.url, { event: "lead.erased", data: e }, ctx, { method: cfg.method, headers: cfg.headers, ...(cfg.secret ? { signingSecret: cfg.secret } : {}) });
    return outcome;
  },
  probes: {
    config: async (cfg) => {
      const problems = webhookDestination.validate!(cfg);
      return problems.length ? { green: false, detail: problems.join("; ") } : { green: true };
    },
    signed_ping: async (raw, ctx) => {
      const cfg = WebhookConfig.parse(raw);
      const out = await postJson(cfg.url, { event: "doctor.ping", data: {} }, { idempotencyKey: "doctor-ping", fetch: ctx.fetch, now: ctx.now }, { headers: cfg.headers, ...(cfg.secret ? { signingSecret: cfg.secret } : {}) });
      return out.ok ? { green: true } : { green: false, detail: out.error };
    },
  },
};
