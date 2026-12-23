import { randomUUID } from "node:crypto";
import { freshPhone, http, type Driver } from "../driver.js";

export interface LgasTarget { url: string; key: string; relayKey: string; campaignId: string }

export function lgas(t: LgasTarget): Driver {
  const idem = () => ({ "idempotency-key": `conf-${randomUUID()}` });
  return {
    async intake(o = {}) {
      const r = await http(t.url, "POST", "/v1/intake/leads", {
        key: o.auth === false ? "lgk_wrong" : t.key,
        headers: { "idempotency-key": o.key ?? `conf-${randomUUID()}` },
        body: {
          campaignId: t.campaignId, schemaVersion: 1, source: "web_form",
          fields: o.invalid ? { first_name: "Sam" } : { first_name: "Sam", phone: o.phone ?? freshPhone(), zip: o.zip ?? "85326", service_interest: "repair" },
          ...(o.consent ? { consents: [{ channel: "sms", disclosureVersion: "sms-v3", grantedAt: new Date().toISOString() }] } : {}),
        },
      });
      const code = r.body.code ?? r.body.error?.code;
      const kind = r.status === 201 ? "created" : r.status === 200 && r.body.deduped ? "duplicate" : r.status === 401 ? "unauthorized" : /idempot/.test(String(code)) ? "key_reused" : r.status === 422 ? "invalid" : "other";
      return { status: r.status, kind, id: r.body.leadId };
    },
    async text(id) {
      const r = await http(t.url, "PUT", `/v1/leads/${id}/messages/speed-to-lead`, { key: t.key, headers: idem(), body: { channel: "sms", template: "speed_to_lead" } });
      const s = r.body.status, reason = r.body.blockedReason ?? r.body.reason ?? undefined;
      return { result: s === "blocked" ? "blocked" : ["pending", "deferred", "claimed", "sent", "queued"].includes(s) ? "allowed" : "other", ...(reason ? { reason } : {}), messageId: r.body.id };
    },
    async slots(id) {
      const r = await http(t.url, "GET", `/v1/leads/${id}/slots?limit=3`, { key: t.key });
      return (r.body.slots ?? []).map((s: { start: string }) => s.start);
    },
    async book(id, start) {
      const r = await http(t.url, "POST", `/v1/leads/${id}/bookings`, { key: t.key, headers: idem(), body: { start } });
      return r.status < 300 ? "booked" : String(r.body.code ?? r.body.error?.code ?? r.status);
    },
    async openHandoff(id) {
      const r = await http(t.url, "POST", `/v1/leads/${id}/handoffs`, { key: t.key, headers: idem(), body: { reason: "price_question" } });
      return { status: r.body.status, id: r.body.id };
    },
    async actOnHandoff(id, verb) {
      const r = await http(t.url, "POST", `/v1/handoffs/${id}/${verb}`, { key: t.relayKey, body: { actor: { kind: "chat", platform: "telegram", id: "9122102421" } } });
      return { http: r.status, status: r.body.status };
    },
    newLeadEvents: ["lead.created", "lead.qualified"],
    async eventTypes(id) {
      const r = await http(t.url, "GET", "/v1/events?limit=200", { key: t.key });
      const items: any[] = r.body.items ?? r.body.events ?? [];
      return items.filter((e) => JSON.stringify(e).includes(id)).map((e) => e.type);
    },
    async readUnknown() {
      return (await http(t.url, "GET", `/v1/leads/${randomUUID()}`, { key: t.key })).status;
    },
  };
}
