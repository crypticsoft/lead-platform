import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LeadExport } from "@lead-platform/contracts";
import { JobStore } from "../src/index.js";
import { boot, consent, lead, post, routeAllTo, writeProject } from "./helpers.js";

const job = (id: string, status: "pending" | "done" | "parked" = "pending") => ({
  id, seq: 0, leadId: id, destination: "crm", lead: { leadId: id } as LeadExport, idempotencyKey: `${id}:crm:lead.created`, attempts: 0, nextAt: 0, status,
});

describe("JSONL spool", () => {
  it("survives a restart: pending and parked stay, done drops out, a torn last line is skipped", () => {
    const p = join(writeProject().dir, "spool.jsonl");
    const a = new JobStore(p);
    a.put({ ...job("1"), seq: a.nextSeq() });
    a.put({ ...job("2"), seq: a.nextSeq() });
    a.put({ ...job("3"), seq: a.nextSeq() });
    a.put({ ...job("1", "done"), seq: 1 });
    a.put({ ...job("3", "parked"), seq: 3, parkedReason: "permanent" });
    appendFileSync(p, '{"op":"put","job":{"id":"4","se'); // crash mid-write
    const b = new JobStore(p);
    expect(b.all().map((j) => `${j.id}:${j.status}`)).toEqual(["2:pending", "3:parked"]);
    expect(b.nextSeq()).toBe(4); // sequence continues, so ordering holds across restarts
    expect(readFileSync(p, "utf8").trim().split("\n")).toHaveLength(2); // compacted
  });

  it("an engine with a spool re-delivers what was pending when the process died", async () => {
    const extra = { destinations: { crm: { kind: "webhook", url: "https://crm.test/hook", mode: "async" } }, routes: routeAllTo("crm") };
    const project = writeProject(extra, { spool: true });
    const t1 = await boot(project, { statuses: [503], retryBaseMs: 1 });
    await t1.engine.ingest("site", post({ fields: lead(), ...consent }));
    await new Promise((x) => setTimeout(x, 20));
    expect(await t1.engine.jobs("pending")).toHaveLength(1);
    const key = t1.calls[0]!.headers["idempotency-key"];
    // "Crash": drop the engine without a clean shutdown, then start a new one on the same spool.
    const t2 = await boot(project, { statuses: [200], retryBaseMs: 1 });
    t2.clock.t += 60_000;
    t2.engine.runner.tick();
    await t2.engine.runner.idle();
    expect(t2.calls).toHaveLength(1);
    expect(t2.calls[0]!.headers["idempotency-key"]).toBe(key);
    expect(await t2.engine.jobs("pending")).toHaveLength(0);
  });
});

/** Phase 1 gate, part 2: SIGTERM and spool restart in a real process. */
const MAIN = new URL("../dist/main.js", import.meta.url).pathname;
describe.skipIf(!existsSync(MAIN))("SIGTERM in a real process", () => {
  async function receiver() {
    let status = 503;
    const hits: string[] = [];
    const s = createServer((req, res) => { hits.push(req.headers["idempotency-key"] as string); res.writeHead(status).end(); });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    return { port: (s.address() as { port: number }).port, hits, set: (n: number) => (status = n), close: () => s.close() };
  }
  function start(cfgPath: string) {
    const child = spawn(process.execPath, [MAIN, "serve", "--config", cfgPath], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const ready = new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`did not start:\n${out}`)), 15_000);
      const i = setInterval(() => { const m = /"msg":"server.started","port":(\d+)/.exec(out); if (m) { clearTimeout(t); clearInterval(i); resolve(Number(m[1])); } }, 20);
    });
    return { child, ready, out: () => out, exited: new Promise<number | null>((r) => child.on("exit", r)) };
  }

  it("drains, leaves undelivered work in the spool, exits 0 — and the next start delivers it", async () => {
    const rcv = await receiver();
    const project = writeProject({ routes: routeAllTo("crm"), destinations: { crm: { kind: "webhook", url: `http://127.0.0.1:${rcv.port}/hook`, mode: "async" } }, delivery: { timeout: "2s", drainTimeout: "400ms", retryBase: "100ms", syncAttempts: 1 } }, { spool: true });
    const first = start(project.path);
    const port = await first.ready;
    const res = await fetch(`http://127.0.0.1:${port}/v1/ingest/site`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer web-key-0123456789abcdef" }, body: JSON.stringify({ fields: lead(), ...consent }) });
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 150));
    expect(rcv.hits.length).toBeGreaterThanOrEqual(1);

    const t0 = Date.now();
    first.child.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2000); // drained and exited well inside the stop timeout
    expect(first.out()).toContain("delivery.retry"); // the drain gave the job its last immediate try
    expect(first.out()).toContain('"msg":"server.stopped","undelivered":1,"spooled":true');
    expect(readFileSync(join(project.dir, "data/spool.jsonl"), "utf8")).toContain("lead.created");

    const seen = new Set(rcv.hits);
    rcv.set(200);
    const second = start(project.path);
    await second.ready;
    await new Promise((r) => setTimeout(r, 600));
    second.child.kill("SIGTERM");
    expect(await second.exited).toBe(0);
    expect(second.out()).toContain('"msg":"delivery.ok"');
    expect(second.out()).toContain('"undelivered":0');
    expect(new Set(rcv.hits).size).toBe(seen.size); // the retry used the same idempotency key
    rcv.close();
  }, 40_000);

  it("engine mode: boots on an in-process database, takes a lead, delivers, and stops cleanly on SIGTERM", async () => {
    const rcv = await receiver();
    rcv.set(200);
    const T = "33333333-3333-4333-8333-333333333333";
    const project = writeProject({
      database: { url: "pglite://./data/pg" }, routes: routeAllTo("crm"),
      sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T, auth: { apiKey: "web-key-0123456789abcdef" } } },
      destinations: { crm: { url: `http://127.0.0.1:${rcv.port}/hook`, mode: "async" } },
    });
    const run = start(project.path);
    const port = await run.ready;
    const res = await fetch(`http://127.0.0.1:${port}/v1/ingest/site`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer web-key-0123456789abcdef" }, body: JSON.stringify({ fields: lead(), ...consent }) });
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 500));
    expect(rcv.hits).toHaveLength(1);
    run.child.kill("SIGTERM");
    expect(await run.exited).toBe(0);
    expect(run.out()).toContain('"msg":"server.stopped","undelivered":0');
    rcv.close();
  }, 40_000);
});