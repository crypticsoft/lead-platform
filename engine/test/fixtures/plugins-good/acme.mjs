import { defineDestination, defineSource, fromFlat } from "@lead-platform/adapters";

// What an agent writes to add an integration: one file, no engine changes.
const dest = defineDestination({
  id: "acme-crm",
  facet: {
    adapterId: "acme-crm", kind: "destination", title: "Acme CRM",
    needs: [{ id: "token", summary: "API token", secret: true }], scopes: [], costMicroUsd: 0, dataSources: [],
    setup: [{ id: "auth", summary: "Check the token", probe: "auth" }],
    probes: [{ id: "auth", summary: "GET /me with the token", effect: "read" }],
  },
  validate: (cfg) => (cfg.token ? [] : ["token is required"]),
  map: (lead) => ({ contact: lead.fields, score: lead.score, ref: lead.leadId }),
  async deliver(payload, ctx, cfg) {
    const res = await ctx.fetch("https://api.acme.test/leads", { method: "POST", headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json", "idempotency-key": ctx.idempotencyKey }, body: JSON.stringify(payload) });
    return res.status < 300 ? { ok: true } : { ok: false, retry: res.status >= 500, error: `HTTP ${res.status}` };
  },
  probes: { auth: async (cfg, ctx) => { const r = await ctx.fetch("https://api.acme.test/me", { method: "GET", headers: { authorization: `Bearer ${cfg.token}` }, body: "" }); return { green: r.status === 200, detail: `HTTP ${r.status}` }; } },
});

const source = defineSource({
  id: "acme-forms",
  facet: { adapterId: "acme-forms", kind: "source", title: "Acme Forms", needs: [], scopes: [], costMicroUsd: 0, dataSources: [], setup: [], probes: [{ id: "sample_parse", summary: "Parse a sample", effect: "read" }] },
  flatten: (b) => b?.submission ?? {},
  toCanonical: (b) => fromFlat(b?.submission ?? {}),
});

export default [dest, source];
