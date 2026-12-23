import { describe, expect, it } from "vitest";
import { checkAdapter } from "@lead-platform/adapters";
import type { Conversion, ConversionAdapter, DeliverCtx } from "@lead-platform/contracts";
import { fakeFetch, NOW } from "./helpers.js";

const load = async (name: string) => (await import(new URL(`../../examples/plugins/${name}.example.mjs`, import.meta.url).href)).default as ConversionAdapter<any> & { type: "conversion" };
const c: Conversion = { eventId: "l1:won", kind: "won", action: "555", at: new Date(NOW).toISOString(), receivedAt: new Date(NOW - 1000).toISOString(), valueCents: 450000, currency: "USD", clickIds: { gclid: "G-1", fbclid: "F-1" }, emailSha256: "e".repeat(64), phoneSha256: "p".repeat(64), phoneDigitsSha256: "d".repeat(64) };
const ctx = (fetch: DeliverCtx["fetch"]): DeliverCtx => ({ idempotencyKey: "k", fetch, now: () => NOW });

describe("conversion plugin examples (against a fake API)", () => {
  it("google: refreshes a token and ingests one event", async () => {
    const a = await load("google-data-manager");
    expect(checkAdapter(a as never)).toEqual([]);
    const calls: { url: string; body: string }[] = [];
    const fetch: DeliverCtx["fetch"] = async (url, init) => {
      calls.push({ url, body: init.body });
      return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(url.includes("oauth2") ? { access_token: "t" } : { requestId: "r1" }) };
    };
    expect(await a.upload(c, ctx(fetch), { customerId: "123-456-7890", clientId: "i", clientSecret: "s", refreshToken: "r" })).toEqual({ ok: true, remoteId: "r1" });
    expect(JSON.parse(calls[1]!.body)).toMatchObject({ destinations: [{ operatingAccount: { accountId: "1234567890" }, productDestinationId: "555" }], encoding: "HEX", events: [{ transactionId: "l1:won", conversionValue: 4500, adIdentifiers: { gclid: "G-1" }, userData: { userIdentifiers: [{ emailAddress: c.emailSha256 }, { phoneNumber: c.phoneSha256 }] } }] });
  });

  it("meta: sends one event with fbc and the digits-only phone hash, and classifies errors", async () => {
    const a = await load("meta-capi");
    expect(checkAdapter(a as never)).toEqual([]);
    const f = fakeFetch([200, 500, 400]);
    const cfg = { pixelId: "1", accessToken: "tok" };
    expect(await a.upload(c, ctx(f.fn), cfg)).toEqual({ ok: true });
    expect(JSON.parse(f.calls[0]!.body).data[0]).toMatchObject({ event_name: "555", event_id: "l1:won", user_data: { ph: [c.phoneDigitsSha256], fbc: `fb.1.${NOW - 1000}.F-1` }, custom_data: { value: 4500, currency: "USD" } });
    expect(f.calls[0]!.url).not.toContain("tok");
    expect(await a.upload(c, ctx(f.fn), cfg)).toMatchObject({ ok: false, retry: true });
    expect(await a.upload(c, ctx(f.fn), cfg)).toMatchObject({ ok: false, retry: false });
  });
});
