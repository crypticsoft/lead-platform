import { randomUUID } from "node:crypto";
import { freshPhone, http, type Driver } from "../driver.js";

export interface LpTarget { url: string; key: string; sourceKey: string; source: string }

export function leadPlatform(t: LpTarget): Driver {
  const action = (name: string, body: unknown) => http(t.url, "POST", `/v1/actions/${name}`, { key: t.key, body });
  return {
    async intake(o = {}) {
      const r = await http(t.url, "POST", `/v1/ingest/${t.source}`, {
        key: o.auth === false ? "wrong-key-0123456789abc" : t.sourceKey,
        headers: o.key ? { "idempotency-key": o.key } : {},
        body: {
          fields: o.invalid ? { first_name: "Sam" } : { first_name: "Sam", phone: o.phone ?? freshPhone(), email: `c-${randomUUID()}@example.com`, zip: o.zip ?? "78701", service: "ac_repair", urgency: "this_week", homeowner: true },
          ...(o.consent ? { consents: [{ channel: "sms_calls", disclosureVersion: "tcpa-2026-03" }] } : {}),
        },
      });
      const kind = [201, 202].includes(r.status) && !r.body.deduped ? "created" : r.status === 200 && r.body.deduped ? "duplicate" : r.status === 401 ? "unauthorized" : /idempot/.test(String(r.body.code)) ? "key_reused" : r.status === 422 ? "invalid" : "other";
      return { status: r.status, kind, id: r.body.leadId };
    },
    async text(id) {
      const r = await http(t.url, "POST", `/v1/leads/${id}/messages/speed-to-lead`, { key: t.key, body: { channel: "sms", template: "speed_to_lead" } });
      const s = r.body.status;
      return { result: s === "blocked" ? "blocked" : ["queued", "pending", "deferred", "sent", "done"].includes(s) ? "allowed" : "other", ...(r.body.reason ? { reason: r.body.reason } : {}), messageId: r.body.id };
    },
    async slots(id) {
      const r = await action("booking.slots", { lead: id });
      return (r.body.slots ?? []).map((s: { start: string }) => s.start);
    },
    async book(id, start) {
      const r = await action("booking.book", { lead: id, start });
      return r.status < 300 ? "booked" : String(r.body.code ?? r.status);
    },
    async openHandoff(id) {
      const r = await action("handoff.open", { lead: id, reason: "price_question" });
      return { status: r.body.status, id: r.body.id };
    },
    async actOnHandoff(id, verb) {
      const r = await action(`handoff.${verb}`, { handoff: id, actor: { kind: "chat", platform: "telegram", id: "9122102421" } });
      return { http: r.status, status: r.body.status };
    },
    newLeadEvents: ["lead.received", "lead.scored", "lead.routed"],
    async eventTypes(id) {
      const r = await action("lead.timeline", { lead: id });
      return (r.body.events ?? []).map((e: { type: string }) => e.type);
    },
    async readUnknown() {
      return (await action("lead.get", { lead: randomUUID() })).status;
    },
  };
}
