import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actions, DataSourceRegistrySchema, type DataSourceRegistry } from "@lead-platform/contracts";
import { allowedUses, DEFAULT_RETRY, nextAttempt } from "../src/index.js";

describe("nextAttempt", () => {
  it("is done on success and keeps the remote id", () => {
    expect(nextAttempt({ ok: true, remoteId: "r1" }, 1)).toEqual({ action: "done", remoteId: "r1" });
  });
  it("parks a permanent failure immediately", () => {
    expect(nextAttempt({ ok: false, retry: false, error: "400" }, 1)).toEqual({ action: "park", reason: "permanent", error: "400" });
  });
  it("backs off exponentially, capped, with neutral jitter by default", () => {
    const d = (n: number) => (nextAttempt({ ok: false, retry: true, error: "503" }, n) as { delayMs: number }).delayMs;
    expect(d(1)).toBe(30_000);
    expect(d(2)).toBe(60_000);
    expect(d(7)).toBe(Math.min(DEFAULT_RETRY.capMs, 30_000 * 64));
  });
  it("honours Retry-After when it is longer, and bounds absurd values", () => {
    const r = (ms: number) => (nextAttempt({ ok: false, retry: true, retryAfterMs: ms, error: "429" }, 1) as { delayMs: number }).delayMs;
    expect(r(120_000)).toBe(120_000);
    expect(r(10 * DEFAULT_RETRY.maxRetryAfterMs)).toBe(DEFAULT_RETRY.maxRetryAfterMs);
  });
  it("parks as exhausted after the last attempt", () => {
    expect(nextAttempt({ ok: false, retry: true, error: "503" }, DEFAULT_RETRY.maxAttempts)).toMatchObject({ action: "park", reason: "exhausted" });
  });
});

describe("allowedUses", () => {
  const registry: DataSourceRegistry = DataSourceRegistrySchema.parse(
    JSON.parse(readFileSync(new URL("../../contracts/fixtures/data-sources.json", import.meta.url), "utf8")),
  );
  it("allows a reviewed first-party source to be texted", () => {
    expect(allowedUses(registry, ["form.web"], "text")).toEqual({ ok: true });
  });
  it("blocks prospect enrichment from export and texting, and unreviewed sources from everything", () => {
    expect(allowedUses(registry, ["enrich.firmographics"], "text")).toMatchObject({ ok: false, reason: "unreviewed" });
    expect(allowedUses(registry, ["form.web", "lookup.dns_mx"], "text")).toMatchObject({ ok: false, sourceId: "lookup.dns_mx", reason: "use_not_allowed" });
    expect(allowedUses(registry, ["nope"], "score")).toMatchObject({ reason: "unknown_source" });
  });
});

describe("action registry", () => {
  it("has unique names that all are noun.verb", () => {
    const names = actions.map((a) => a.name);
    expect(new Set(names).size).toBe(names.length);
    for (const a of actions) expect(a.name).toMatch(/^[a-z]+\.[a-z]+$/);
  });
  it("sends every outbound message through the send gate and never lets a proposer decide", () => {
    expect(actions.find((a) => a.name === "message.send")?.summary).toMatch(/send gate/);
    expect(actions.find((a) => a.name === "proposal.decide")?.humanOnly).toBe(true);
    expect(actions.find((a) => a.name === "message.send")?.needsApproval).toBe(true);
  });
  it("redacts every lead read for agents", () => {
    // Export and erasure are refused to agents outright, so there is nothing to redact.
    for (const a of actions.filter((x) => x.name.startsWith("lead.") && !("humanOnly" in x && x.humanOnly))) expect(a.redactForAgents).toBe(true);
  });
});
