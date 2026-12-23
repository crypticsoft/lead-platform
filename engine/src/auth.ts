import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SourceAdapter, SourceConfig } from "@lead-platform/contracts";

export const safeEqual = (a: string, b: string): boolean => {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
};

export type TurnstileVerifier = (secret: string, token: string, ip: string | null) => Promise<boolean>;

/** Cloudflare Turnstile siteverify. Fails closed on network errors. */
export const cloudflareTurnstile: TurnstileVerifier = async (secret, token, ip) => {
  try {
    const form = new URLSearchParams({ secret, response: token });
    if (ip) form.set("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form, signal: AbortSignal.timeout(5000) });
    return ((await res.json()) as { success?: boolean }).success === true;
  } catch {
    return false;
  }
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function apiKeyFrom(headers: Headers): string | undefined {
  const auth = headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return headers.get("x-api-key") ?? undefined;
}

export interface AuthRequest {
  headers: Headers;
  rawBody: string;
  body: unknown;
  ip: string | null;
}

/**
 * A request passes if ANY configured method passes. The config schema refuses a source with none, so a source can
 * never be public by accident. A dry run skips Turnstile only (its tokens are single-use and a dry run writes nothing).
 */
export async function authenticate(src: SourceConfig, adapter: SourceAdapter, req: AuthRequest, verify: TurnstileVerifier, dryRun = false): Promise<{ ok: true; method: string } | { ok: false; reason: string }> {
  const a = src.auth;
  const keys = a.apiKey === undefined ? [] : Array.isArray(a.apiKey) ? a.apiKey : [a.apiKey];
  const key = apiKeyFrom(req.headers);
  if (key && keys.some((k) => safeEqual(k, key))) return { ok: true, method: "apiKey" };

  if (a.hmac) {
    const d = adapter.hmacDefaults ?? { header: "x-signature", algorithm: "sha256" as const, encoding: "hex" as const, prefix: "" };
    const header = (a.hmac.header ?? d.header).toLowerCase();
    const got = req.headers.get(header);
    if (got) {
      const digest = createHmac(a.hmac.algorithm ?? d.algorithm, a.hmac.secret).update(req.rawBody).digest(a.hmac.encoding ?? d.encoding);
      if (safeEqual(got.trim(), (a.hmac.prefix ?? d.prefix) + digest)) return { ok: true, method: "hmac" };
    }
  }

  if (a.bodyKey && isObj(req.body)) {
    const v = req.body[a.bodyKey.field ?? adapter.bodyKeyField ?? "key"];
    if (typeof v === "string" && safeEqual(v, a.bodyKey.value)) return { ok: true, method: "bodyKey" };
  }

  if (a.turnstile) {
    if (dryRun && keys.length === 0 && !a.hmac && !a.bodyKey) return { ok: true, method: "dry-run" };
    const h = req.headers.get("cf-turnstile-response");
    const t = h ?? (isObj(req.body) ? (req.body.turnstileToken ?? req.body["cf-turnstile-response"]) : undefined);
    if (typeof t === "string" && (await verify(a.turnstile.secret, t, req.ip))) return { ok: true, method: "turnstile" };
  }
  return { ok: false, reason: "no configured auth method accepted this request" };
}

/** Transport-only values (the body key, Turnstile token) never reach a destination. */
export function stripAuthFields(body: unknown, src: SourceConfig, adapter: SourceAdapter): unknown {
  if (!isObj(body)) return body;
  const out = { ...body };
  if (src.auth.bodyKey) delete out[src.auth.bodyKey.field ?? adapter.bodyKeyField ?? "key"];
  delete out.turnstileToken;
  delete out["cf-turnstile-response"];
  return out;
}
