import { describe, expect, it } from "vitest";
import { LeadExportSchema, type LeadExport } from "@lead-platform/contracts";
import { nextAttempt } from "@lead-platform/kernel";
import { classify, idempotencyKey, parseRetryAfter, postJson, RateLimiter, sign, verify, webhookDestination, type DeliverCtx, type FetchLike } from "../src/index.js";

const SECRET = "whsec_" + Buffer.from("test-secret-0123456789").toString("base64");
const NOW = 1_766_000_000_000;
const lead: LeadExport = LeadExportSchema.parse({
  leadId: "7c2b1c1e-6c8a-4e7b-9f0a-2b3c4d5e6f70", campaignId: "c", receivedAt: "2026-12-20T00:00:00Z",
  fields: { zip: "85326" }, score: 80, tier: "hot", route: "auto_dispatch",
});

const fakeFetch = (status: number, headers: Record<string, string> = {}, calls: unknown[] = []): FetchLike =>
  async (url, init) => {
    calls.push({ url, init });
    return { status, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, text: async () => "" };
  };
const ctx = (f: FetchLike, extra: Partial<DeliverCtx> = {}): DeliverCtx => ({ idempotencyKey: idempotencyKey(lead.leadId, "webhook"), fetch: f, now: () => NOW, ...extra });

describe("Standard Webhooks signing", () => {
  it("signs a known vector deterministically and verifies it", () => {
    const sig = sign(SECRET, "msg_1", 1_766_000_000, '{"a":1}');
    expect(sig).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(sign(SECRET, "msg_1", 1_766_000_000, '{"a":1}')).toBe(sig);
    const headers = { "webhook-id": "msg_1", "webhook-timestamp": "1766000000", "webhook-signature": sig };
    expect(verify(SECRET, headers, '{"a":1}', NOW)).toBe(true);
  });
  it("rejects a tampered body, a wrong secret, a stale timestamp and a missing header", () => {
    const h = { "webhook-id": "m", "webhook-timestamp": "1766000000", "webhook-signature": sign(SECRET, "m", 1_766_000_000, "body") };
    expect(verify(SECRET, h, "bodY", NOW)).toBe(false);
    expect(verify("whsec_" + Buffer.from("other").toString("base64"), h, "body", NOW)).toBe(false);
    expect(verify(SECRET, h, "body", NOW + 10 * 60_000)).toBe(false);
    expect(verify(SECRET, { ...h, "webhook-signature": "" }, "body", NOW)).toBe(false);
  });
  it("accepts any of several space-separated signatures (key rotation)", () => {
    const good = sign(SECRET, "m", 1_766_000_000, "b");
    expect(verify(SECRET, { "webhook-id": "m", "webhook-timestamp": "1766000000", "webhook-signature": `v1,AAAA ${good}` }, "b", NOW)).toBe(true);
  });
});

describe("response classification", () => {
  it("2xx is done; 429 and 5xx retry; other 4xx is permanent", () => {
    expect(classify(204, null, NOW)).toEqual({ ok: true });
    expect(classify(503, null, NOW)).toMatchObject({ ok: false, retry: true });
    expect(classify(429, "7", NOW)).toMatchObject({ ok: false, retry: true, retryAfterMs: 7000 });
    expect(classify(422, null, NOW)).toMatchObject({ ok: false, retry: false });
  });
  it("parses Retry-After as seconds or as an HTTP date", () => {
    expect(parseRetryAfter("3", NOW)).toBe(3000);
    expect(parseRetryAfter(new Date(NOW + 5000).toUTCString(), NOW)).toBeGreaterThanOrEqual(4000);
    expect(parseRetryAfter("soon", NOW)).toBeUndefined();
  });
});

describe("webhook destination", () => {
  it("sends a signed, idempotent request and reports success", async () => {
    const calls: any[] = [];
    const out = await webhookDestination.deliver(webhookDestination.map(lead, { url: "https://x.test/hook", secret: SECRET }), ctx(fakeFetch(200, {}, calls)), { url: "https://x.test/hook", secret: SECRET });
    expect(out).toEqual({ ok: true });
    const h = calls[0].init.headers;
    expect(h["idempotency-key"]).toBe(`${lead.leadId}:webhook:lead.created`);
    expect(verify(SECRET, h, calls[0].init.body, NOW)).toBe(true);
    expect(JSON.parse(calls[0].init.body)).toMatchObject({ event: "lead.created", data: { leadId: lead.leadId } });
  });
  it("feeds the kernel's retry decision: 429 retries after Retry-After, 400 parks", async () => {
    const cfg = { url: "https://x.test/hook" };
    const limited = await webhookDestination.deliver(webhookDestination.map(lead, cfg), ctx(fakeFetch(429, { "retry-after": "120" })), cfg);
    expect(nextAttempt(limited, 1)).toEqual({ action: "retry", delayMs: 120_000 });
    const bad = await webhookDestination.deliver(webhookDestination.map(lead, cfg), ctx(fakeFetch(400)), cfg);
    expect(nextAttempt(bad, 1)).toMatchObject({ action: "park", reason: "permanent" });
  });
  it("turns a network failure into a retryable outcome instead of throwing", async () => {
    const boom: FetchLike = async () => { throw new TypeError("fetch failed"); };
    expect(await postJson("https://x.test", {}, ctx(boom))).toMatchObject({ ok: false, retry: true });
  });
  it("ships a facet with a probe for every setup step that names one", () => {
    const f = webhookDestination.facet;
    for (const s of f.setup) if (s.probe) expect(f.probes.map((p) => p.id)).toContain(s.probe);
  });
});

describe("RateLimiter", () => {
  it("lets a burst through, then spaces calls at the provider's rate", () => {
    const rl = new RateLimiter(25, 25, 0);
    const waits = Array.from({ length: 27 }, () => rl.take(0));
    expect(waits.slice(0, 25).every((w) => w === 0)).toBe(true);
    expect(waits[25]).toBe(40);
    expect(waits[26]).toBe(80);
  });
  it("refills with time", () => {
    const rl = new RateLimiter(1, 1, 0);
    expect(rl.take(0)).toBe(0);
    expect(rl.take(0)).toBe(1000);
    expect(new RateLimiter(1, 1, 0).take(5000)).toBe(0);
  });
});
