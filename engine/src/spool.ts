import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LeadExport } from "@lead-platform/contracts";

export type JobStatus = "pending" | "done" | "parked";

export interface Job {
  id: string;
  /** Monotonic sequence: jobs of one (lead, destination) group run oldest first. */
  seq: number;
  leadId: string;
  /** Config name of the destination (not the adapter kind). */
  destination: string;
  lead: LeadExport;
  idempotencyKey: string;
  attempts: number;
  nextAt: number;
  status: JobStatus;
  lastError?: string;
  parkedReason?: "permanent" | "exhausted";
}

/**
 * The relay's durability without a database: an append-only JSONL file of `put` records (the latest per job wins).
 * On boot the file is replayed and compacted: finished jobs drop out, pending and parked ones stay. A torn last
 * line from a crash is skipped rather than refusing to boot. With no path it is a plain in-memory store.
 */
export class JobStore {
  private readonly jobs = new Map<string, Job>();
  private seq = 0;

  constructor(private readonly path?: string) {
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { op: "put"; job: Job };
          if (rec.op === "put") this.jobs.set(rec.job.id, rec.job);
        } catch {
          /* torn line */
        }
      }
      for (const [id, j] of this.jobs) if (j.status === "done") this.jobs.delete(id);
      this.seq = Math.max(0, ...[...this.jobs.values()].map((j) => j.seq));
      this.compact();
    }
  }

  nextSeq(): number {
    return ++this.seq;
  }
  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }
  all(): Job[] {
    return [...this.jobs.values()].sort((a, b) => a.seq - b.seq);
  }
  put(job: Job): void {
    if (job.status === "done" && !this.path) this.jobs.delete(job.id);
    else this.jobs.set(job.id, job);
    if (this.path) appendFileSync(this.path, `${JSON.stringify({ op: "put", job })}\n`);
    if (job.status === "done") this.jobs.delete(job.id);
  }
  private compact(): void {
    if (!this.path) return;
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, this.all().map((job) => `${JSON.stringify({ op: "put", job })}\n`).join(""));
    renameSync(tmp, this.path);
  }
  get durable(): boolean {
    return this.path !== undefined;
  }
}
