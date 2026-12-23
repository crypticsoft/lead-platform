import { createHash } from "node:crypto";
import type { DeliverCtx, FetchLike, Outcome } from "@lead-platform/contracts";
import { DEFAULT_RETRY, nextAttempt, type RetryPolicy } from "@lead-platform/kernel";
import type { Deliverer } from "../runner.js";
import type { Db, Row } from "./db.js";
import { runReply, type ReplyJob, type ReplyRuntime } from "./reply.js";
import { runSend, type MessagingRuntime, type SendEvent, type SendJob } from "./messaging.js";
import type { WorkRuntime } from "./enroll.js";
import { runSequenceStep, type SequenceEvent, type SequenceJob } from "./sequences.js";
import { loadExport } from "./store.js";
import { loadSuppression, type SuppressPayload } from "./suppress.js";
import { runSla, type SlaEvent, type SlaJob } from "./tasks.js";

import type { ConvertPayload } from "./conversions.js";
export interface PgRunnerOptions {
  policy?: RetryPolicy;
  concurrency?: number;
  timeoutMs?: number;
  tickMs?: number;
  /** A claimed job not finished by then is handed to another worker (the first one crashed or hung). */
  leaseMs?: number;
  now?: () => number;
  jitter?: () => number;
  fetch?: FetchLike;
  onEvent?: (e: { type: "delivered" | "retry" | "parked"; tenantId: string; leadId: string; destination: string; attempts: number; detail?: string }) => void;
  /** Present when `messaging` is configured: the runner then also runs `send` jobs. */
  messaging?: () => MessagingRuntime | undefined;
  onSendEvent?: (e: SendEvent) => void;
  /** Present when `engagement` is configured: the runner then also runs `sequence` and `sla` jobs. */
  work?: () => WorkRuntime | undefined;
  onWorkEvent?: (e: SequenceEvent | SlaEvent) => void;
  /** Present when `agent` is configured: the runner then also runs `reply` jobs. */
  reply?: () => ReplyRuntime | undefined;
}

interface Claimed { id: string; tenant_id: string; key: string; kind: string; attempts: number; payload: { leadId: string; destination: string } }

/**
 * Postgres job runner. Workers claim with `FOR UPDATE SKIP LOCKED` and a lease, so any number of engine processes can
 * run at once and a crashed worker's jobs come back when the lease expires.
 * Ordering: a job is claimable only if no earlier job of its group (lead + destination) is unfinished, parked included,
 * so a permanent failure parks its own group and nothing else.
 */
export class PgRunner {
  private active = 0;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly now: () => number;
  private readonly policy: RetryPolicy;
  private readonly inflight = new Set<Promise<void>>();

  constructor(private readonly db: Db, private readonly d: Deliverer, private readonly o: PgRunnerOptions = {}) {
    this.now = o.now ?? Date.now;
    this.policy = o.policy ?? DEFAULT_RETRY;
  }

  start(): void {
    this.stopped = false;
    this.timer ??= setInterval(() => void this.tick(), this.o.tickMs ?? 250);
    this.timer.unref?.();
    void this.tick();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async claim(limit: number): Promise<Claimed[]> {
    const at = new Date(this.now()).toISOString();
    const lease = new Date(this.now() + (this.o.leaseMs ?? 60_000)).toISOString();
    return this.db.tx((q) =>
      q.query<Claimed>(
        `UPDATE jobs SET status = 'running', lease_until = $2
         WHERE id IN (
           SELECT j.id FROM jobs j
           WHERE j.kind IN ('deliver', 'send', 'sequence', 'sla', 'reply', 'suppress', 'erase', 'convert') AND (
               (j.status = 'pending' AND j.run_at <= $1)
            OR (j.status = 'running' AND j.lease_until < $1))
             AND NOT EXISTS (SELECT 1 FROM jobs e WHERE e.tenant_id = j.tenant_id AND e.group_key = j.group_key AND e.seq < j.seq AND e.status <> 'done')
           ORDER BY j.run_at, j.seq LIMIT $3 FOR UPDATE SKIP LOCKED)
         RETURNING id, tenant_id, key, kind, attempts, payload`,
        [at, lease, limit],
      ),
    );
  }

  /** Claim and run one batch; resolves when every claimed job has finished. Used by the timer and by tests. */
  async tick(): Promise<number> {
    if (this.stopped) return 0;
    const room = (this.o.concurrency ?? 8) - this.active;
    if (room <= 0) return 0;
    const jobs = await this.claim(room);
    for (const j of jobs) {
      this.active++;
      const p = this.run(j).finally(() => { this.active--; this.inflight.delete(p); });
      this.inflight.add(p);
    }
    await Promise.all([...this.inflight]);
    return jobs.length;
  }

  private async runConvert(j: Claimed): Promise<void> {
    const p = j.payload as unknown as ConvertPayload;
    const attempts = j.attempts + 1;
    const ctx: DeliverCtx = { idempotencyKey: j.key, fetch: this.o.fetch ?? (globalThis.fetch as unknown as FetchLike), now: this.now, signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000), ...(this.o.timeoutMs ? { timeoutMs: this.o.timeoutMs } : {}) };
    let outcome: Outcome & { skipped?: string };
    try {
      outcome = this.d.convert ? await this.d.convert(j.tenant_id, p, ctx) : { ok: false, retry: false, error: "conversions are not configured" };
    } catch (e) {
      outcome = { ok: false, retry: true, error: (e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message };
    }
    const next = nextAttempt(outcome, attempts, this.policy, (this.o.jitter ?? Math.random)());
    const at = new Date(this.now()).toISOString();
    const skipped = outcome.ok ? outcome.skipped : undefined;
    const base = { uploader: p.uploader, kind: p.kind, ...(p.valueCents === undefined ? {} : { valueCents: p.valueCents }) };
    await this.db.tx(async (q) => {
      // Erased while the call ran: the job is already closed and stays so.
      const live = await q.query("SELECT 1 FROM jobs WHERE id = $1 AND status = 'running' FOR UPDATE", [j.id]);
      if (!live.length) return;
      const ev = (type: string, payload: unknown) => q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$3,'engine',$4,$5)", [j.tenant_id, p.leadId, type, payload, at]);
      if (next.action === "done") {
        await q.query("UPDATE jobs SET status='done', attempts=$2, lease_until=NULL, last_error=$3 WHERE id=$1", [j.id, attempts, skipped ? "skipped" : null]);
        await ev(skipped ? "conversion.skipped" : "conversion.sent", { ...base, ...(skipped ? { reason: skipped } : {}) });
      } else if (next.action === "retry") {
        await q.query("UPDATE jobs SET status='pending', attempts=$2, lease_until=NULL, run_at=$3, last_error=$4 WHERE id=$1", [j.id, attempts, new Date(this.now() + next.delayMs).toISOString(), outcome.ok ? "" : outcome.error]);
      } else {
        await q.query("UPDATE jobs SET status='parked', attempts=$2, lease_until=NULL, last_error=$3, parked_reason=$4 WHERE id=$1", [j.id, attempts, next.error, next.reason]);
        await ev("conversion.failed", { ...base, error: next.error });
      }
    });
    this.o.onEvent?.({ type: next.action === "done" ? "delivered" : next.action === "retry" ? "retry" : "parked", tenantId: j.tenant_id, leadId: p.leadId, destination: `convert:${p.uploader}`, attempts, ...(outcome.ok ? {} : { detail: outcome.error }) });
  }

  private async run(j: Claimed): Promise<void> {
    if (j.kind === "convert") return this.runConvert(j);
    if (j.kind === "reply") {
      const rt = this.o.reply?.();
      if (!rt) {
        await this.db.tx((q) => q.query("UPDATE jobs SET status='parked', lease_until=NULL, last_error='agent is not configured', parked_reason='permanent' WHERE id=$1", [j.id]));
        return;
      }
      try {
        await runReply(this.db, rt, j as unknown as ReplyJob);
      } catch (e) {
        rt.messaging.log("error", "reply.error", { jobId: j.id, error: (e as Error).message }); // the lease expires and another pass retries
      }
      return;
    }
    if (j.kind === "sequence" || j.kind === "sla") {
      const w = this.o.work?.();
      if (!w) {
        await this.db.tx((q) => q.query("UPDATE jobs SET status='parked', lease_until=NULL, last_error='engagement is not configured', parked_reason='permanent' WHERE id=$1", [j.id]));
        return;
      }
      try {
        this.o.onWorkEvent?.(j.kind === "sla" ? await runSla(this.db, w, j as unknown as SlaJob) : await runSequenceStep(this.db, this.o.messaging?.(), w, j as unknown as SequenceJob));
      } catch (e) {
        w.log("error", `${j.kind}.error`, { jobId: j.id, error: (e as Error).message }); // a database error: the lease expires and another pass retries
      }
      return;
    }
    if (j.kind === "send") {
      const rt = this.o.messaging?.();
      if (!rt) {
        // Messaging was removed from config: park rather than drop, so the step is visible and can be retried.
        await this.db.tx((q) => q.query("UPDATE jobs SET status='parked', lease_until=NULL, last_error='messaging is not configured', parked_reason='permanent' WHERE id=$1", [j.id]));
        return;
      }
      try {
        this.o.onSendEvent?.(await runSend(this.db, rt, j as unknown as SendJob));
      } catch (e) {
        // Unexpected (a database error): leave the lease to expire so another pass picks it up.
        rt.log("error", "send.error", { jobId: j.id, error: (e as Error).message });
      }
      return;
    }
    const attempts = j.attempts + 1;
    const { leadId, destination } = j.payload;
    const optOut = j.kind === "suppress";
    const erasing = j.kind === "erase";
    let outcome: Outcome;
    const lead = await loadExport(this.db, j.tenant_id, leadId);
    if (!lead && !optOut && !erasing) outcome = { ok: false, retry: false, error: "lead record no longer exists (deleted or expired)" };
    else if (!this.d.has(destination)) outcome = { ok: false, retry: false, error: `destination "${destination}" is no longer configured` };
    else {
      // A suppression job's key holds the address hash, which stays here.
      const ctx: DeliverCtx = { idempotencyKey: optOut ? createHash("sha256").update(j.key).digest("hex") : j.key, fetch: this.o.fetch ?? (globalThis.fetch as unknown as FetchLike), now: this.now, signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000), ...(this.o.timeoutMs ? { timeoutMs: this.o.timeoutMs } : {}) };
      try {
        outcome = optOut
          ? await this.d.suppress!(destination, await loadSuppression(this.db, j.tenant_id, j.payload as unknown as SuppressPayload), ctx)
          : erasing ? await this.d.erase!(destination, leadId, ctx)
          : await this.d.deliver(destination, lead!, ctx);
      } catch (e) {
        outcome = { ok: false, retry: true, error: (e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message };
      }
    }
    const next = nextAttempt(outcome, attempts, this.policy, (this.o.jitter ?? Math.random)());
    const base = { tenantId: j.tenant_id, leadId, destination, attempts };
    const at = new Date(this.now()).toISOString();
    const evLead = lead || erasing ? leadId : null; // an erased lead keeps its row, so its erasure stays on its timeline
    await this.db.tx(async (q) => {
      if (next.action === "done") {
        await q.query("UPDATE jobs SET status='done', attempts=$2, lease_until=NULL, last_error=NULL WHERE id=$1", [j.id, attempts]);
        await q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,$5,'engine',$3,$4)", [j.tenant_id, evLead, ({ leadId, destination, attempts, ...(next.remoteId ? { remoteId: next.remoteId } : {}) }), at, optOut ? "suppression.sent" : erasing ? "erasure.sent" : "delivery.done"]);
        if (next.remoteId && !optOut && !erasing) await q.query("INSERT INTO external_refs (tenant_id, object_type, remote_id, revision) VALUES ($1,$2,$3,$4)", [j.tenant_id, `${destination}:lead`, next.remoteId, next.revision ?? null]);
      } else if (next.action === "retry") {
        await q.query("UPDATE jobs SET status='pending', attempts=$2, lease_until=NULL, run_at=$3, last_error=$4 WHERE id=$1", [j.id, attempts, new Date(this.now() + next.delayMs).toISOString(), outcome.ok ? "" : outcome.error]);
      } else {
        await q.query("UPDATE jobs SET status='parked', attempts=$2, lease_until=NULL, last_error=$3, parked_reason=$4 WHERE id=$1", [j.id, attempts, next.error, next.reason]);
        await q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,$2,'delivery.parked','engine',$3,$4)", [j.tenant_id, evLead, ({ leadId, destination, attempts, reason: next.reason, error: next.error }), at]);
      }
    });
    this.o.onEvent?.({ type: next.action === "done" ? "delivered" : next.action === "retry" ? "retry" : "parked", ...base, ...(outcome.ok ? {} : { detail: outcome.error }) });
  }

  /** Re-queue a parked job (the `job.retry` action). */
  async retry(jobId: string): Promise<boolean> {
    const r = await this.db.tx((q) => q.query("UPDATE jobs SET status='pending', attempts=0, run_at=$2, parked_reason=NULL WHERE id=$1 AND status='parked' RETURNING id", [jobId, new Date(this.now()).toISOString()]));
    return r.length > 0;
  }

  /** `blocked` are message steps the send gate stopped (no consent, suppressed): a decision, not a failure, so they are not `parked`. */
  async counts(): Promise<{ pending: number; running: number; parked: number; blocked: number }> {
    const r = await this.db.tx((q) => q.query<{ status: string; blocked: boolean; n: string }>("SELECT status, coalesce(parked_reason LIKE 'blocked:%', false) AS blocked, count(*)::text AS n FROM jobs WHERE status <> 'done' GROUP BY 1, 2"));
    const n = (s: string, blocked = false) => Number(r.find((x) => x.status === s && !!x.blocked === blocked)?.n ?? 0);
    return { pending: n("pending"), running: n("running"), parked: n("parked"), blocked: n("parked", true) };
  }

  async jobs(state?: string): Promise<Row[]> {
    return this.db.tx((q) => q.query("SELECT id, tenant_id, payload->>'leadId' AS lead_id, coalesce(CASE WHEN kind IN ('suppress','erase') THEN kind || ':' || (payload->>'destination') WHEN kind = 'convert' THEN 'convert:' || (payload->>'uploader') END, payload->>'destination', 'send:' || (payload->>'step'), 'sequence:' || (payload->>'sequence'), 'sla:' || (payload->>'phase'), 'reply:' || (payload->>'providerSid')) AS destination, status, attempts, run_at, last_error, parked_reason FROM jobs WHERE ($1::text IS NULL OR status = $1) AND status <> 'done' ORDER BY seq", [state ?? null]));
  }

  /** Shutdown: stop claiming, let in-flight deliveries finish (up to the timeout). Pending work stays in Postgres. */
  async drain(timeoutMs: number): Promise<number> {
    this.stop();
    this.stopped = true;
    let t: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all([...this.inflight]), new Promise<void>((r) => (t = setTimeout(r, timeoutMs)))]);
    clearTimeout(t);
    return (await this.counts()).pending;
  }
}
