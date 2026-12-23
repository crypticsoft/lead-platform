import type { Outcome } from "@lead-platform/contracts";

export interface RetryPolicy {
  maxAttempts: number;
  baseMs: number;
  capMs: number;
  /** A provider's Retry-After above this is treated as the cap, so one header cannot park a job for days. */
  maxRetryAfterMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 8, baseMs: 30_000, capMs: 6 * 3_600_000, maxRetryAfterMs: 24 * 3_600_000 };

export type NextAttempt =
  | { action: "done"; remoteId?: string; revision?: string }
  | { action: "retry"; delayMs: number }
  | { action: "park"; reason: "permanent" | "exhausted"; error: string };

/**
 * Retry or park, from a delivery outcome and how many attempts have been made (including this one).
 * `jitter01` is supplied by the caller (0..1, 0.5 = none) so this stays a pure function.
 * A permanent failure parks only its own group; it never blocks other leads or destinations.
 */
export function nextAttempt(outcome: Outcome, attempts: number, policy: RetryPolicy = DEFAULT_RETRY, jitter01 = 0.5): NextAttempt {
  if (outcome.ok) return { action: "done", ...(outcome.remoteId ? { remoteId: outcome.remoteId } : {}), ...(outcome.revision ? { revision: outcome.revision } : {}) };
  if (!outcome.retry) return { action: "park", reason: "permanent", error: outcome.error };
  if (attempts >= policy.maxAttempts) return { action: "park", reason: "exhausted", error: outcome.error };
  const backoff = Math.min(policy.capMs, policy.baseMs * 2 ** Math.max(0, attempts - 1));
  const jittered = Math.round(backoff * (0.8 + 0.4 * Math.min(1, Math.max(0, jitter01))));
  const asked = outcome.retryAfterMs === undefined ? 0 : Math.min(outcome.retryAfterMs, policy.maxRetryAfterMs);
  return { action: "retry", delayMs: Math.max(jittered, asked) };
}
