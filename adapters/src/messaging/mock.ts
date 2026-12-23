import { FacetSchema, type Delivery, type MessagingAdapter, type Notification } from "@lead-platform/contracts";

export interface MockMessagingConfig {
  /** Every sent notification lands here (tests and dry runs). */
  sink?: Notification[];
  /** Fail the next n sends with this delivery. */
  failTimes?: number;
  fail?: Extract<Delivery, { status: "failed" }>;
}

const left = new WeakMap<object, number>();

/** Records sends in memory and can be told to fail. For tests and dry runs. */
export const mockMessaging: MessagingAdapter<MockMessagingConfig> = {
  id: "mock",
  facet: FacetSchema.parse({ adapterId: "mock", kind: "messaging", title: "In-memory mock", probes: [{ id: "config", summary: "Always green", effect: "read" }] }),
  channels: ["sms", "email", "call"],
  async send(n, _ctx, cfg) {
    const remaining = left.get(cfg) ?? cfg.failTimes ?? 0;
    if (remaining > 0) {
      left.set(cfg, remaining - 1);
      return cfg.fail ?? { status: "failed", retryable: true, error: "mock_503" };
    }
    left.set(cfg, 0);
    if (cfg.sink?.some((x) => x.idempotencyKey === n.idempotencyKey)) return { status: "sent", providerMessageId: `mock_${n.idempotencyKey.slice(0, 8)}` };
    cfg.sink?.push(n);
    return { status: "sent", providerMessageId: `mock_${n.idempotencyKey.slice(0, 8)}` };
  },
};
