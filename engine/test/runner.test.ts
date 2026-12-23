import { describe, expect, it } from "vitest";
import type { LeadExport, Outcome } from "@lead-platform/contracts";
import { JobStore, Runner, type Deliverer } from "../src/index.js";

const lead = (id: string): LeadExport => ({ leadId: id, campaignId: "c", receivedAt: "2026-01-01T00:00:00Z", fields: {}, score: 1, tier: "warm", route: "r", reasons: [], attribution: {}, consent: {} });

function harness(script: (dest: string, leadId: string, n: number) => Outcome) {
  const clock = { t: 1_000_000 };
  const log: string[] = [];
  const counts = new Map<string, number>();
  const d: Deliverer = {
    has: () => true,
    deliver: async (dest, l) => {
      const k = `${l.leadId}:${dest}`;
      const n = (counts.get(k) ?? 0) + 1;
      counts.set(k, n);
      log.push(`${k}#${n}`);
      return script(dest, l.leadId, n);
    },
  };
  const events: string[] = [];
  const store = new JobStore();
  const runner = new Runner(store, d, { now: () => clock.t, jitter: () => 0.5, onEvent: (e) => events.push(`${e.type}:${e.job.leadId}:${e.job.destination}`), policy: { maxAttempts: 3, baseMs: 1000, capMs: 60_000, maxRetryAfterMs: 60_000 } });
  const add = (leadId: string, destination: string) => runner.enqueue({ id: `${leadId}-${destination}-${store.nextSeq()}`, leadId, destination, lead: lead(leadId), idempotencyKey: `${leadId}:${destination}:lead.created` });
  const settle = () => new Promise((r) => setTimeout(r, 15));
  return { clock, log, events, store, runner, add, settle };
}

describe("runner", () => {
  it("retries with exponential backoff, then parks as exhausted", async () => {
    const h = harness(() => ({ ok: false, retry: true, error: "HTTP 503" }));
    h.add("a", "crm");
    await h.settle();
    expect(h.log).toEqual(["a:crm#1"]);
    h.clock.t += 1000; h.runner.tick(); await h.settle();
    expect(h.log).toHaveLength(2);
    h.clock.t += 2000; h.runner.tick(); await h.settle();
    expect(h.log).toHaveLength(3);
    expect(h.store.all()[0]).toMatchObject({ status: "parked", parkedReason: "exhausted", attempts: 3 });
  });

  it("a permanent failure parks at once and does not touch other leads or destinations", async () => {
    const h = harness((dest, leadId) => (dest === "crm" && leadId === "a" ? { ok: false, retry: false, error: "HTTP 400" } : { ok: true }));
    h.add("a", "crm"); h.add("a", "chat"); h.add("b", "crm");
    await h.settle();
    const by = Object.fromEntries(h.store.all().map((j) => [`${j.leadId}:${j.destination}`, j.status]));
    expect(by).toEqual({ "a:crm": "parked" }); // delivered jobs leave the store
    expect(h.events).toContain("delivered:b:crm");
    expect(h.events).toContain("delivered:a:chat");
  });

  it("jobs for one lead and destination run oldest first; a parked job holds back only its own group", async () => {
    const h = harness((_d, leadId, n) => (leadId === "a" && n === 1 ? { ok: false, retry: false, error: "HTTP 422" } : { ok: true }));
    h.add("a", "crm"); // parks
    await h.settle();
    h.add("a", "crm"); // same group: blocked behind the parked job
    h.add("b", "crm"); // other group: runs
    await h.settle();
    expect(h.log).toEqual(["a:crm#1", "b:crm#1"]);
    const parked = h.store.all().find((j) => j.status === "parked")!;
    h.runner.retry(parked.id); // operator retries the parked job; the second one follows it
    await h.settle(); await h.settle();
    expect(h.log).toEqual(["a:crm#1", "b:crm#1", "a:crm#2", "a:crm#3"]);
    expect(h.store.all()).toHaveLength(0);
  });

  it("parks as permanent when its destination has been removed from config", async () => {
    const store = new JobStore();
    const r = new Runner(store, { has: () => false, deliver: async () => ({ ok: true }) });
    r.enqueue({ id: "x", leadId: "a", destination: "gone", lead: lead("a"), idempotencyKey: "k" });
    await new Promise((res) => setTimeout(res, 15));
    expect(store.get("x")).toMatchObject({ status: "parked", parkedReason: "permanent" });
  });

  it("drain gives every waiting job one immediate try, ignoring backoff, and returns what is left", async () => {
    const h = harness((_d, leadId) => (leadId === "ok" ? { ok: true } : { ok: false, retry: true, error: "HTTP 503" }));
    h.add("bad", "crm"); await h.settle();
    expect(h.log).toHaveLength(1);
    h.add("ok", "crm");
    const left = await h.runner.drain(200);
    expect(h.log.filter((l) => l.startsWith("bad"))).toHaveLength(2); // retried despite backoff
    expect(left.map((j) => j.leadId)).toEqual(["bad"]);
  });
});
