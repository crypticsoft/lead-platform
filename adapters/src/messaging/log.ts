import { FacetSchema, maskContact, type MessagingAdapter } from "@lead-platform/contracts";
import { createHash } from "node:crypto";

export interface LogMessagingConfig { /** Where the line goes; default stdout. Tests pass a collector. */ write?: (line: string) => void }

const seen = new Map<string, string>();

/**
 * Prints one JSON line per notification and reports it sent. For local runs, demos and tests. Contact details are
 * masked: the line shows that a phone or email was there, never the value. Same key, same answer: sent at most once.
 * Ported from lgas `notifiers/stdout.py`.
 */
export const logMessaging: MessagingAdapter<LogMessagingConfig> = {
  id: "log",
  facet: FacetSchema.parse({ adapterId: "log", kind: "messaging", title: "Log messages to stdout", probes: [{ id: "config", summary: "Always green", effect: "read" }] }),
  channels: ["sms", "email", "call"],
  async send(n, ctx, cfg) {
    const prior = seen.get(n.idempotencyKey);
    if (prior) return { status: "sent", providerMessageId: prior };
    const id = `log_${createHash("sha256").update(n.idempotencyKey).digest("hex").slice(0, 16)}`;
    const line = JSON.stringify({ level: "info", time: new Date(ctx.now()).toISOString(), msg: "message.log", notification: { template: n.template, channel: n.channel, recipient: n.recipient, tenantId: n.tenantId, text: n.text, data: n.data, contact: maskContact(n.contact), idempotencyKey: n.idempotencyKey, providerMessageId: id } });
    (cfg.write ?? ((l) => void process.stdout.write(`${l}\n`)))(line);
    seen.set(n.idempotencyKey, id);
    return { status: "sent", providerMessageId: id };
  },
};
