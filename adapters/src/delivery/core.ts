import type { Outcome } from "@lead-platform/contracts";
import { signedHeaders } from "./signing.js";

import type { DeliverCtx } from "@lead-platform/contracts";
export type { DeliverCtx, FetchLike } from "@lead-platform/contracts";

/** Standard Webhooks signing secret travels beside the context, not in it: only adapters that sign need it. */
export interface SignOpts { signingSecret?: string }

export const idempotencyKey = (leadId: string, destinationId: string, event = "lead.created") => `${leadId}:${destinationId}:${event}`;

/** Retry-After as milliseconds: delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

/** Classify an HTTP response: 2xx done; 408/425/429/5xx retry (honouring Retry-After); other 4xx permanent. */
export function classify(status: number, retryAfter: string | null, nowMs: number): Outcome {
  if (status >= 200 && status < 300) return { ok: true };
  const retryAfterMs = parseRetryAfter(retryAfter, nowMs);
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return { ok: false, retry: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), error: `HTTP ${status}` };
  }
  return { ok: false, retry: false, error: `HTTP ${status}` };
}

/** One HTTP call: JSON body, idempotency key, optional Standard Webhooks signature. Never throws. */
export async function postJson(url: string, payload: unknown, ctx: DeliverCtx, opts: SignOpts & { headers?: Record<string, string>; method?: string } = {}): Promise<Outcome & { body?: string }> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "idempotency-key": ctx.idempotencyKey,
    ...(opts.headers ?? {}),
    ...(opts.signingSecret ? signedHeaders(opts.signingSecret, ctx.idempotencyKey, ctx.now(), body) : {}),
  };
  try {
    const res = await ctx.fetch(url, { method: opts.method ?? "POST", headers, body, signal: ctx.signal ?? AbortSignal.timeout(ctx.timeoutMs ?? 10_000) });
    const text = await res.text();
    const out = classify(res.status, res.headers.get("retry-after"), ctx.now());
    return { ...out, body: text };
  } catch (e) {
    return { ok: false, retry: true, error: e instanceof Error ? e.name : "network_error" };
  }
}

/**
 * Per-connection rate limit (a token bucket): a provider's writes-per-second cap becomes a wait, not a 429.
 * `take` returns how long to wait in ms (0 = go now). The caller owns the clock.
 */
export class RateLimiter {
  private tokens: number;
  private last: number;
  constructor(private readonly perSecond: number, private readonly burst = perSecond, nowMs = 0) {
    this.tokens = burst;
    this.last = nowMs;
  }
  take(nowMs: number): number {
    this.tokens = Math.min(this.burst, this.tokens + ((nowMs - this.last) / 1000) * this.perSecond);
    this.last = nowMs;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    const wait = Math.ceil(((1 - this.tokens) / this.perSecond) * 1000);
    this.tokens -= 1; // reserve: the next caller queues behind this one
    return wait;
  }
}
