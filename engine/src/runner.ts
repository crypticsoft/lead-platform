import type { DeliverCtx, FetchLike, LeadExport, Outcome, Suppression } from "@lead-platform/contracts";
import { nextAttempt, type RetryPolicy, DEFAULT_RETRY } from "@lead-platform/kernel";
import type { Job, JobStore } from "./spool.js";

export interface Deliverer {
  /** Engine mode: tell an ad platform about one result. `skipped` says why nothing was sent. */
  convert?(tenantId: string, payload: import("./pg/conversions.js").ConvertPayload, ctx: DeliverCtx): Promise<Outcome & { skipped?: string }>;
  /** Map and deliver one lead to one configured destination. Never throws for provider errors. */
  deliver(destination: string, lead: LeadExport, ctx: DeliverCtx): Promise<import("@lead-platform/contracts").Outcome>;
  has(destination: string): boolean;
  /** Engine mode: whether the destination can be told about opt-outs, and telling it. */
  suppresses?(destination: string): boolean;
  suppress?(destination: string, s: Suppression, ctx: DeliverCtx): Promise<Outcome>;
  erase?(destination: string, leadId: string, ctx: DeliverCtx): Promise<Outcome>;
}

export interface RunnerOptions {
  policy?: RetryPolicy;
  concurrency?: number;
  timeoutMs?: number;
  tickMs?: number;
  now?: () => number;
  /** 0..1; injected so tests are deterministic. */
  jitter?: () => number;
  fetch?: FetchLike;
  onEvent?: (e: { type: "delivered" | "retry" | "parked"; job: Job; detail?: string }) => void;
}

/**
 * Runs queued deliveries. Rules:
 *  - backoff, retry and parking come from the kernel's `nextAttempt`;
 *  - jobs for one (lead, destination) run oldest first, and a parked job blocks only its own group;
 *  - a destination removed from config parks its jobs as permanent rather than dropping them.
 */
export class Runner {
  private active = 0;
  private timer: NodeJS.Timeout | undefined;
  private waiters: (() => void)[] = [];
  private readonly now: () => number;
  private readonly policy: RetryPolicy;

  constructor(private readonly store: JobStore, private readonly d: Deliverer, private readonly o: RunnerOptions = {}) {
    this.now = o.now ?? Date.now;
    this.policy = o.policy ?? DEFAULT_RETRY;
  }

  get inFlight(): number {
    return this.active;
  }
  get pending(): number {
    return this.store.all().filter((j) => j.status === "pending").length;
  }

  enqueue(job: Omit<Job, "seq" | "attempts" | "status" | "nextAt"> & { nextAt?: number }): Job {
    const full: Job = { attempts: 0, status: "pending", nextAt: this.now(), ...job, seq: this.store.nextSeq() };
    this.store.put(full);
    queueMicrotask(() => this.tick());
    return full;
  }

  start(): void {
    this.timer ??= setInterval(() => this.tick(), this.o.tickMs ?? 250);
    this.timer.unref?.();
    this.tick();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Re-queue a parked job (the `job.retry` action). */
  retry(id: string): Job | undefined {
    const j = this.store.get(id);
    if (!j || j.status !== "parked") return undefined;
    const next: Job = { ...j, status: "pending", attempts: 0, nextAt: this.now() };
    delete next.parkedReason;
    this.store.put(next);
    queueMicrotask(() => this.tick());
    return next;
  }

  private blocked(job: Job, all: Job[]): boolean {
    return all.some((o) => o.id !== job.id && o.leadId === job.leadId && o.destination === job.destination && o.seq < job.seq && o.status !== "done");
  }

  /** During a drain each pending job gets exactly one immediate try, whatever its backoff says. */
  private drainTried: Set<string> | undefined;

  tick(): void {
    const t = this.now();
    const all = this.store.all();
    for (const job of all) {
      if (this.active >= (this.o.concurrency ?? 8)) break;
      if (job.status !== "pending" || this.running.has(job.id)) continue;
      if (this.drainTried) {
        if (this.drainTried.has(job.id)) continue;
        this.drainTried.add(job.id);
      } else if (job.nextAt > t) continue;
      if (this.blocked(job, all)) continue;
      this.running.add(job.id);
      void this.run(job);
    }
    if (this.active === 0 && this.idleNow()) this.waiters.splice(0).forEach((f) => f());
  }
  private readonly running = new Set<string>();

  private idleNow(): boolean {
    const t = this.now();
    return !this.store.all().some((j) => j.status === "pending" && j.nextAt <= t);
  }

  private async run(job: Job): Promise<void> {
    this.active++;
    try {
      const attempts = job.attempts + 1;
      let outcome: import("@lead-platform/contracts").Outcome;
      if (!this.d.has(job.destination)) {
        outcome = { ok: false, retry: false, error: `destination "${job.destination}" is no longer configured` };
      } else {
        const ac = AbortSignal.timeout(this.o.timeoutMs ?? 10_000);
        try {
          outcome = await this.d.deliver(job.destination, job.lead, {
            idempotencyKey: job.idempotencyKey,
            fetch: this.o.fetch ?? (globalThis.fetch as unknown as FetchLike),
            now: this.now,
            ...(this.o.timeoutMs ? { timeoutMs: this.o.timeoutMs } : {}),
            signal: ac,
          });
        } catch (e) {
          outcome = { ok: false, retry: true, error: (e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message };
        }
      }
      const next = nextAttempt(outcome, attempts, this.policy, (this.o.jitter ?? Math.random)());
      if (next.action === "done") {
        this.store.put({ ...job, attempts, status: "done" });
        this.o.onEvent?.({ type: "delivered", job });
      } else if (next.action === "retry") {
        const updated: Job = { ...job, attempts, nextAt: this.now() + next.delayMs, lastError: outcome.ok ? "" : outcome.error };
        this.store.put(updated);
        this.o.onEvent?.({ type: "retry", job: updated, detail: updated.lastError ?? "" });
      } else {
        const parked: Job = { ...job, attempts, status: "parked", parkedReason: next.reason, lastError: next.error };
        this.store.put(parked);
        this.o.onEvent?.({ type: "parked", job: parked, detail: `${next.reason}: ${next.error}` });
      }
    } finally {
      this.running.delete(job.id);
      this.active--;
      this.tick();
    }
  }

  /**
   * Shutdown: give every waiting job one immediate try (ignoring backoff), wait until nothing is in flight or the
   * timeout passes, then stop. Jobs still pending stay in the spool, so a restart picks them up; without a spool
   * they are returned so the caller can log what was lost.
   */
  async drain(timeoutMs: number): Promise<Job[]> {
    this.stop();
    const deadline = this.now() + timeoutMs;
    this.drainTried = new Set();
    this.tick();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      (async () => {
        while (this.active > 0) await new Promise((r) => setTimeout(r, 10));
      })(),
      new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, deadline - this.now())))),
    ]);
    clearTimeout(timer);
    this.drainTried = undefined;
    return this.store.all().filter((j) => j.status === "pending");
  }

  async idle(): Promise<void> {
    if (this.active === 0 && this.idleNow()) return;
    await new Promise<void>((r) => this.waiters.push(r));
  }
}
