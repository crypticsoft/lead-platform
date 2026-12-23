import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Standard Webhooks signing (https://www.standardwebhooks.com): HMAC-SHA256 over `${id}.${timestamp}.${body}`,
 * base64, sent as `webhook-signature: v1,<sig>` with `webhook-id` and `webhook-timestamp` (unix seconds).
 * Secrets look like `whsec_<base64>`.
 */
const keyOf = (secret: string) => Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");

export function sign(secret: string, id: string, timestampSec: number, body: string): string {
  return `v1,${createHmac("sha256", keyOf(secret)).update(`${id}.${timestampSec}.${body}`).digest("base64")}`;
}

export function signedHeaders(secret: string, id: string, nowMs: number, body: string): Record<string, string> {
  const ts = Math.floor(nowMs / 1000);
  return { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": sign(secret, id, ts, body) };
}

/** Receiving side: constant-time compare, replay window, any of several space-separated signatures. */
export function verify(secret: string, headers: Record<string, string>, body: string, nowMs: number, toleranceSec = 300): boolean {
  const id = headers["webhook-id"];
  const ts = Number(headers["webhook-timestamp"]);
  const sigs = headers["webhook-signature"];
  if (!id || !sigs || !Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > toleranceSec) return false;
  const expected = Buffer.from(sign(secret, id, ts, body));
  return sigs.split(" ").some((s) => {
    const got = Buffer.from(s);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
