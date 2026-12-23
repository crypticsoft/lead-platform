import { createHash } from "node:crypto";
import { CampaignConfigSchema } from "@lead-platform/contracts";
import { compileCampaign, replayCampaign, type CampaignImpact, type CompiledCampaign, type StoredLead } from "@lead-platform/kernel";
import type { Db, Row, Sql } from "./db.js";
import { resolveMember } from "./tasks.js";

/**
 * Proposals with replay (ported from lgas `approvals/*`). A proposal is a `documents` row of kind `campaign` with a status:
 * `pending` -> `approved` | `rejected`, then published (`applied_at`). Approving changes nothing but the proposal; applying
 * publishes the campaign as the next live version, and is idempotent. An approver sees the diff plus what the proposal
 * would do to the tenant's recent leads (the kernel's `replayCampaign`), computed once at filing and again on request.
 * Only a person decides, never the proposer, and only a member whose role is the proposal's `requiredRole` (or `owner`).
 * Events carry ids and versions, never the campaign body or a lead's contact data.
 */
export interface ProposalRuntime {
  /** The campaign live now, by id. */
  live(campaignId: string): CompiledCampaign | undefined;
  /** Declared checks this engine has nothing to run; a campaign with any may not be filed or published. */
  unrunnable(c: CompiledCampaign): string[];
  /** Make a compiled campaign the live one (called once an apply has been recorded). */
  publish(c: CompiledCampaign): void;
  /** The tenants that use a campaign id (a source names both), so a proposal cannot reach another tenant's campaign. */
  tenantsOf(campaignId: string): string[];
  now: () => number;
  defaultWindowDays: number;
}

export interface Proposal {
  id: string; tenantId: string; kind: "campaign"; campaignId: string; version: string; baseVersion: string | null; title: string;
  status: "pending" | "approved" | "rejected"; requiredRole: string; proposedBy: string; decidedBy: string | null; decidedAt: string | null; decisionReason: string | null;
  apply: { status: "pending" | "applied" | "failed"; appliedAt: string | null; error: string | null };
  impact: CampaignImpact | { status: "unavailable"; reason: string } | null; createdAt: string;
}
export type Fail = { status: "fail"; http: number; code: string; message: string; details?: unknown };
const bad = (http: number, code: string, message: string, details?: unknown): Fail => ({ status: "fail", http, code, message, ...(details ? { details } : {}) });

interface Doc extends Row { id: string; tenant_id: string; subject: string; version: number; body: { campaign: unknown }; status: "pending" | "approved" | "rejected"; impact: Proposal["impact"]; title: string | null; proposed_by: string; required_role: string; base_version: string | null; decided_by: string | null; decided_at: string | null; decision_reason: string | null; applied_at: string | null; apply_error: string | null; created_at: string; content_hash: string }
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const ev = (q: Sql, tenantId: string, type: string, payload: unknown, at: string, actor: string) => q.query("INSERT INTO events (tenant_id, lead_id, type, actor, payload, occurred_at) VALUES ($1,NULL,$2,$3,$4,$5)", [tenantId, type, actor, payload, at]);

const out = (d: Doc): Proposal => ({
  id: d.id, tenantId: d.tenant_id, kind: "campaign", campaignId: d.subject, version: (d.body.campaign as { version: string }).version, baseVersion: d.base_version, title: d.title ?? d.subject,
  status: d.status, requiredRole: d.required_role, proposedBy: d.proposed_by, decidedBy: d.decided_by, decidedAt: iso(d.decided_at), decisionReason: d.decision_reason,
  apply: { status: d.applied_at ? "applied" : d.apply_error ? "failed" : "pending", appliedAt: iso(d.applied_at), error: d.apply_error }, impact: d.impact, createdAt: iso(d.created_at)!,
});

const num = (v: string) => v.split(".").map(Number);
/** a > b for semver strings. */
export function newerThan(a: string, b: string): boolean {
  const x = num(a), y = num(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** The tenant's recent leads of one campaign, rebuilt as campaign input. Newest first, at most 5000. */
async function recentLeads(q: Sql, campaignId: string, since: number): Promise<{ leads: StoredLead[]; truncated: boolean }> {
  const rows = await q.query<{ checks: StoredLead["checks"] | null; id: string; contact: Record<string, unknown>; fields: Record<string, unknown>; consent: Record<string, { granted?: boolean; textVersion?: string }>; received_at: string }>(
    "SELECT id, contact, fields, consent, received_at, (SELECT e.payload->'results' FROM events e WHERE e.lead_id = leads.id AND e.type = 'lead.checked' LIMIT 1) AS checks FROM leads WHERE campaign_id = $1 AND erased_at IS NULL AND received_at >= $2::timestamptz ORDER BY received_at DESC LIMIT 5001", [campaignId, new Date(since).toISOString()]);
  const leads = rows.slice(0, 5000).map((r): StoredLead => ({
    id: r.id, fields: { ...r.contact, ...r.fields }, receivedAt: new Date(r.received_at).getTime(), ...(r.checks ? { checks: r.checks } : {}),
    consent: Object.fromEntries(Object.entries(r.consent ?? {}).map(([k, v]) => [k, { granted: v.granted !== false, textVersion: String(v.textVersion ?? "") }])),
  }));
  return { leads, truncated: rows.length > 5000 };
}

async function computeImpact(q: Sql, rt: ProposalRuntime, d: Doc, windowDays: number): Promise<NonNullable<Proposal["impact"]>> {
  const live = rt.live(d.subject);
  if (!live) return { status: "unavailable", reason: "campaign_not_live" };
  let proposed: CompiledCampaign;
  try { proposed = compileCampaign(d.body.campaign); } catch { return { status: "unavailable", reason: "campaign_not_compilable" }; }
  const { leads, truncated } = await recentLeads(q, d.subject, rt.now() - windowDays * 86_400_000);
  const impact = await replayCampaign(live, proposed, leads);
  return truncated ? ({ ...impact, truncated: true } as CampaignImpact) : impact;
}

export type ProposeResult = { status: "ok"; proposal: Proposal; created: boolean } | Fail;

export async function propose(q: Sql, rt: ProposalRuntime, tenantId: string, i: { campaign: unknown; title?: string | undefined; actor: string; requiredRole?: string | undefined }): Promise<ProposeResult> {
  const parsed = CampaignConfigSchema.safeParse(i.campaign);
  if (!parsed.success) return bad(422, "validation_failed", "the campaign does not validate", parsed.error.issues.slice(0, 20).map((x) => ({ path: x.path.join("."), message: x.message })));
  const cfg = parsed.data;
  let filed: CompiledCampaign;
  try { filed = compileCampaign(cfg); } catch (e) { return bad(422, "campaign_not_compilable", (e as Error).message.split("\n")[0]!); }
  const missing = rt.unrunnable(filed);
  if (missing.length) return bad(422, "check_unavailable", missing[0]!, missing);
  const live = rt.live(cfg.id);
  if (!live || !rt.tenantsOf(cfg.id).includes(tenantId)) return bad(422, "unknown_campaign", `no campaign "${cfg.id}" is live for this tenant`);
  if (!newerThan(cfg.version, live.config.version)) return bad(422, "stale_version", `version ${cfg.version} is not newer than the live ${live.config.version}`);
  await q.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`proposal:${tenantId}:${cfg.id}`]);
  const hash = createHash("sha256").update(canonical(cfg)).digest("hex");
  const same = (await q.query<Doc>("SELECT * FROM documents WHERE kind = 'campaign' AND subject = $1 AND content_hash = $2 AND status IN ('pending','approved') ORDER BY version DESC LIMIT 1", [cfg.id, hash]))[0];
  if (same) return { status: "ok", proposal: out(same), created: false }; // filing the same thing again is the same proposal
  const at = new Date(rt.now()).toISOString();
  const next = Number((await q.query<{ v: number | null }>("SELECT max(version) AS v FROM documents WHERE kind = 'campaign'"))[0]?.v ?? 0) + 1;
  const d = (await q.query<Doc>(
    "INSERT INTO documents (tenant_id, kind, version, content_hash, status, body, subject, title, proposed_by, required_role, base_version, created_at) VALUES ($1,'campaign',$2,$3,'pending',$4,$5,$6,$7,$8,$9,$10) RETURNING *",
    [tenantId, next, hash, { campaign: cfg }, cfg.id, i.title ?? `${cfg.id} ${cfg.version}`, i.actor, i.requiredRole ?? "owner", live.config.version, at]))[0]!;
  const impact = await computeImpact(q, rt, d, rt.defaultWindowDays);
  d.impact = impact;
  await q.query("UPDATE documents SET impact = $2 WHERE id = $1", [d.id, impact]);
  await ev(q, tenantId, "proposal.created", { proposalId: d.id, kind: "campaign", campaignId: cfg.id, version: cfg.version, baseVersion: live.config.version }, at, i.actor);
  return { status: "ok", proposal: out(d), created: true };
}

export async function listProposals(q: Sql, f: { status?: string | undefined; limit?: number } = {}): Promise<Proposal[]> {
  return (await q.query<Doc>("SELECT * FROM documents WHERE kind = 'campaign' AND ($1::text IS NULL OR status = $1) ORDER BY created_at DESC, version DESC LIMIT $2", [f.status ?? null, f.limit ?? 50])).map(out);
}
export async function getProposal(q: Sql, id: string): Promise<Proposal | undefined> {
  const d = (await q.query<Doc>("SELECT * FROM documents WHERE id = $1 AND kind = 'campaign'", [id]))[0];
  return d ? out(d) : undefined;
}

/** Recompute the impact (a pending proposal only; anything else comes back unchanged). */
export async function recomputeImpact(q: Sql, rt: ProposalRuntime, id: string, windowDays?: number): Promise<{ status: "ok"; proposal: Proposal } | Fail> {
  const d = (await q.query<Doc>("SELECT * FROM documents WHERE id = $1 AND kind = 'campaign' FOR UPDATE", [id]))[0];
  if (!d) return bad(404, "not_found", "no such proposal");
  if (windowDays !== undefined && !(Number.isInteger(windowDays) && windowDays >= 1 && windowDays <= 365)) return bad(422, "validation_failed", "windowDays must be 1 to 365");
  if (d.status !== "pending") return { status: "ok", proposal: out(d) };
  d.impact = await computeImpact(q, rt, d, windowDays ?? rt.defaultWindowDays);
  await q.query("UPDATE documents SET impact = $2 WHERE id = $1", [id, d.impact]);
  return { status: "ok", proposal: out(d) };
}

export type Actor = { kind: "member"; userId: string } | { kind: "chat"; platform: string; id: string };

/**
 * A person decides. The human is looked up among the tenant's members (by id, or by chat identity), must hold the proposal's
 * role (or be an owner), and must not be the proposer. The same decision again returns the proposal; a different one is 409.
 */
export async function decide(q: Sql, rt: ProposalRuntime, id: string, i: { decision: "approve" | "reject"; reason?: string | undefined; actor: Actor }): Promise<{ status: "ok"; proposal: Proposal; changed: boolean } | Fail> {
  const d = (await q.query<Doc>("SELECT * FROM documents WHERE id = $1 AND kind = 'campaign' FOR UPDATE", [id]))[0];
  if (!d) return bad(404, "not_found", "no such proposal");
  const m = await resolveMember(q, i.actor);
  if (!m) return bad(403, "unknown_member", "the person is not a member of this tenant");
  const role = (await q.query<{ role: string }>("SELECT role FROM members WHERE id = $1", [m.userId]))[0]!.role;
  if (role !== d.required_role && role !== "owner") return bad(403, "role_required", `deciding this needs the ${d.required_role} role`);
  if (d.proposed_by === `member:${m.userId}`) return bad(403, "proposer_cannot_decide", "a proposal is decided by someone other than its proposer");
  const status = i.decision === "approve" ? "approved" : "rejected";
  if (d.status !== "pending") {
    return d.status === status && d.decided_by === `member:${m.userId}` ? { status: "ok", proposal: out(d), changed: false } : bad(409, "already_decided", `the proposal is already ${d.status}`);
  }
  if (i.decision === "reject" && !i.reason?.trim()) return bad(422, "validation_failed", "a rejection needs a reason");
  const at = new Date(rt.now()).toISOString();
  const u = (await q.query<Doc>("UPDATE documents SET status = $2, decided_by = $3, decided_at = $4, decision_reason = $5 WHERE id = $1 RETURNING *", [id, status, `member:${m.userId}`, at, i.reason?.trim() ?? null]))[0]!;
  await ev(q, d.tenant_id, `proposal.${status}`, { proposalId: id, campaignId: d.subject }, at, `member:${m.userId}`);
  return { status: "ok", proposal: out(u), changed: true };
}

/**
 * Publish an approved proposal as the next live version. Idempotent: an applied proposal returns itself and writes nothing.
 * A refusal the retry cannot fix (a newer version went live since, or the campaign no longer compiles) is recorded as the
 * apply's error and leaves the proposal approved; apply again once the cause is gone.
 */
export async function apply(q: Sql, rt: ProposalRuntime, id: string, actor: string): Promise<{ status: "ok"; proposal: Proposal; changed: boolean } | Fail> {
  const d = (await q.query<Doc>("SELECT * FROM documents WHERE id = $1 AND kind = 'campaign' FOR UPDATE", [id]))[0];
  if (!d) return bad(404, "not_found", "no such proposal");
  if (d.applied_at) return { status: "ok", proposal: out(d), changed: false };
  if (d.status !== "approved") return bad(409, "not_approved", `the proposal is ${d.status}`);
  const at = new Date(rt.now()).toISOString();
  const refuse = async (error: string) => {
    const u = (await q.query<Doc>("UPDATE documents SET apply_error = $2 WHERE id = $1 RETURNING *", [id, error]))[0]!;
    await ev(q, d.tenant_id, "proposal.apply_failed", { proposalId: id, error }, at, actor);
    return { status: "ok" as const, proposal: out(u), changed: false };
  };
  const cfg = d.body.campaign as { id: string; version: string };
  const live = rt.live(cfg.id);
  if (live && !newerThan(cfg.version, live.config.version)) return refuse(`stale_base: version ${live.config.version} went live after this proposal was written; file a new one`);
  let compiled: CompiledCampaign;
  try { compiled = compileCampaign(cfg); } catch (e) { return refuse(`not_publishable: ${(e as Error).message.split("\n")[0]}`); }
  const missing = rt.unrunnable(compiled);
  if (missing.length) return refuse(`check_unavailable: ${missing[0]}`);
  const u = (await q.query<Doc>("UPDATE documents SET applied_at = $2, apply_error = NULL WHERE id = $1 RETURNING *", [id, at]))[0]!;
  // Anything still pending for an older base is now stale; it stays pending so its impact can be read, and its apply will refuse.
  await ev(q, d.tenant_id, "proposal.applied", { proposalId: id, campaignId: cfg.id, version: cfg.version }, at, actor);
  rt.publish(compiled);
  return { status: "ok", proposal: out(u), changed: true };
}

/** At boot: the latest applied campaign of every tenant overrides the file's when it is newer. Owner role (no tenant). */
export async function loadPublished(db: Db): Promise<CompiledCampaign[]> {
  const rows = await db.tx((q) => q.query<{ subject: string; body: { campaign: unknown } }>("SELECT subject, body FROM documents WHERE kind = 'campaign' AND applied_at IS NOT NULL ORDER BY version"));
  const latest = new Map<string, unknown>();
  for (const r of rows) {
    const prev = latest.get(r.subject) as { version: string } | undefined;
    const cur = r.body.campaign as { version: string };
    if (!prev || newerThan(cur.version, prev.version)) latest.set(r.subject, r.body.campaign);
  }
  return [...latest.values()].map((c) => compileCampaign(c));
}
