import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../src/index.js";
import { boot, closeDbs, consent, freshDb, lead, post, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROPOSER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OPS = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const LIVE = JSON.parse(readFileSync(new URL("../../contracts/fixtures/campaigns/home-services-quote.json", import.meta.url), "utf8"));
const who = (userId: string) => ({ kind: "member" as const, userId });

/** The live campaign with its first scoring term worth nothing: emergency leads score lower. */
const flatter = (version = "1.5.0") => {
  const c = structuredClone(LIVE);
  c.version = version;
  c.scoring.terms[0].cases[0].value = 0;
  return c;
};
const withoutInstall = () => {
  const c = structuredClone(LIVE);
  c.version = "1.6.0";
  const f = c.fields.find((x: { key: string }) => x.key === "service");
  f.options = f.options.filter((o: { value: string }) => o.value !== "install");
  return c;
};

async function bootProposals(o: { leads?: boolean } = {}) {
  const db = await freshDb();
  const project = writeProject({ database: { url: "pglite://memory" }, sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } } }, { requireConsent: false });
  const t = await boot(project, { db, nudge: false });
  await db.tx((q) => q.query("INSERT INTO members (id, tenant_id, role, chat_identities) VALUES ($1,$4,'owner','{}'), ($2,$4,'owner',$5), ($3,$4,'agent_ops','{}')", [OWNER, PROPOSER, OPS, T1, { telegram: "tg-9" }]));
  const ids: string[] = [];
  if (o.leads !== false) {
    for (const [i, f] of [{ urgency: "emergency" }, { urgency: "emergency", service: "ac_repair" }, { urgency: "this_week" }].entries()) {
      const r = await t.engine.ingest("site", post({ fields: lead({ phone: `(512) 555-01${40 + i}`, ...f }), ...consent }));
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      ids.push(r.body.leadId as string);
    }
  }
  return { ...t, db, project, ids };
}
type T = Awaited<ReturnType<typeof bootProposals>>;
const file = async (t: T, campaign: unknown, actor = `member:${PROPOSER}`) => t.engine.proposeChange({ campaign: campaign as never }, actor);
const decide = (t: T, id: unknown, decision: string, actor: unknown, reason?: string) => t.engine.proposalDecide(id as string, { decision, ...(reason ? { reason } : {}), actor: actor as never });

describe("filing and replay", () => {
  it("files a proposal with what it would do to the leads already received", async () => {
    const t = await bootProposals();
    const r = await file(t, flatter());
    expect(r.status).toBe(201);
    const p = r.body as { id: string; status: string; version: string; baseVersion: string; impact: Record<string, any> };
    expect(p).toMatchObject({ status: "pending", version: "1.5.0", baseVersion: "1.4.0", kind: "campaign", campaignId: "hvac_quote_request" });
    expect(p.impact).toMatchObject({ status: "ready", leadsScored: 3, validation: { checked: 3, wouldFail: 0 } });
    // Two emergency leads lose 40 points: the stored decision is untouched, only "before" and "after" are compared.
    expect(p.impact.changed.either).toBeGreaterThan(0);
    expect(p.impact.examples.length).toBeGreaterThan(0);
    expect(JSON.stringify(p.impact)).not.toMatch(/555|Sam/);
    expect(p.impact.tierMix.before).not.toEqual(p.impact.tierMix.after);
    const stored = (await t.engine.leadTimeline(T1, t.ids[0]!)).find((e) => e.type === "lead.scored")!;
    expect(stored.payload).toMatchObject({ score: expect.any(Number) });
    expect(t.engine.campaigns.get("hvac_quote_request")!.config.version).toBe("1.4.0"); // nothing live changed
  });

  it("files the same thing once, and refuses a stale version, an unknown campaign and an invalid document", async () => {
    const t = await bootProposals();
    const a = await file(t, flatter());
    const b = await file(t, flatter());
    expect(b.status).toBe(200);
    expect(b.body.id).toBe(a.body.id);
    expect(await file(t, flatter("1.4.0"))).toMatchObject({ status: 422, body: { code: "stale_version" } });
    expect(await file(t, { ...flatter(), id: "other_campaign" })).toMatchObject({ status: 422, body: { code: "unknown_campaign" } });
    expect((await file(t, { id: "x" })).body.code).toBe("validation_failed");
    expect((await t.engine.proposeChange({})).status).toBe(422);
    expect((await t.engine.proposalList(undefined, "pending")).body.proposals).toHaveLength(1);
  });

  it("reports the leads a stricter form would turn away, and says so plainly when there are none", async () => {
    const t = await bootProposals();
    const p = (await file(t, withoutInstall())).body as { impact: Record<string, any> };
    expect(p.impact.validation).toMatchObject({ checked: 3, wouldFail: 2 });
    expect(p.impact.validation.fields[0]).toMatchObject({ leads: 2 });
    expect(p.impact.validation.fields[0].path).toContain("service");
    const empty = await bootProposals({ leads: false });
    expect(((await file(empty, flatter())).body as { impact: { status: string } }).impact.status).toBe("no_recent_leads");
  });

  it("recomputes on request over a window, and leaves a decided proposal alone", async () => {
    const t = await bootProposals();
    const id = (await file(t, flatter())).body.id as string;
    expect(((await t.engine.proposalReplay(id, 1)).body.impact as { status: string }).status).toBe("ready");
    t.clock.t += 5 * 86_400_000;
    expect(((await t.engine.proposalReplay(id, 1)).body.impact as { status: string }).status).toBe("no_recent_leads");
    expect((await t.engine.proposalReplay(id, 999)).status).toBe(422);
    expect((await t.engine.proposalReplay("33333333-3333-4333-8333-333333333333")).status).toBe(404);
    await decide(t, id, "reject", who(OWNER), "not now");
    expect(((await t.engine.proposalReplay(id, 1)).body.impact as { status: string }).status).toBe("no_recent_leads"); // unchanged
  });
});

describe("deciding and applying", () => {
  it("only a person with the role decides, and never the proposer", async () => {
    const t = await bootProposals();
    const id = (await file(t, flatter())).body.id as string;
    expect(await decide(t, id, "approve", who("dddddddd-dddd-4ddd-8ddd-dddddddddddd"))).toMatchObject({ status: 403, body: { code: "unknown_member" } });
    expect(await decide(t, id, "approve", who(OPS))).toMatchObject({ status: 403, body: { code: "role_required" } });
    expect(await decide(t, id, "approve", who(PROPOSER))).toMatchObject({ status: 403, body: { code: "proposer_cannot_decide" } });
    expect(await decide(t, id, "approve", { kind: "chat", platform: "telegram", id: "tg-9" })).toMatchObject({ status: 403, body: { code: "proposer_cannot_decide" } }); // the proposer, by chat id
    expect(await decide(t, id, "reject", who(OWNER))).toMatchObject({ status: 422 }); // a rejection needs a reason
    expect(await decide(t, id, "maybe", who(OWNER))).toMatchObject({ status: 422 });
    expect(await decide(t, id, "approve", { kind: "nobody" })).toMatchObject({ status: 422 });
    expect(((await t.engine.proposalGet(id)).body as { status: string }).status).toBe("pending");
    expect(t.engine.campaigns.get("hvac_quote_request")!.config.version).toBe("1.4.0");
  });

  it("approving publishes the next version: new leads score under it, and a repeat changes nothing", async () => {
    const t = await bootProposals();
    const id = (await file(t, flatter())).body.id as string;
    const before = (await t.engine.ingest("site", post({ fields: lead({ phone: "(512) 555-0180", urgency: "emergency" }), ...consent }))).body;
    const r = await decide(t, id, "approve", who(OWNER));
    expect(r.body).toMatchObject({ status: "approved", decidedBy: `member:${OWNER}`, apply: { status: "applied" } });
    expect(t.engine.campaigns.get("hvac_quote_request")!.config.version).toBe("1.5.0");
    const after = (await t.engine.ingest("site", post({ fields: lead({ phone: "(512) 555-0181", urgency: "emergency" }), ...consent }))).body;
    expect(after.score as number).toBeLessThan(before.score as number);
    const again = await decide(t, id, "approve", who(OWNER));
    expect(again.body.apply).toMatchObject({ status: "applied", appliedAt: (r.body.apply as { appliedAt: string }).appliedAt });
    expect(await decide(t, id, "reject", who(OWNER), "changed my mind")).toMatchObject({ status: 409, body: { code: "already_decided" } });
    expect((await t.engine.proposalApply(id)).body.apply).toMatchObject({ status: "applied" });
    const types = (await t.db.tx((q) => q.query<{ type: string }>("SELECT type FROM events WHERE lead_id IS NULL ORDER BY seq"))).map((e) => e.type);
    expect(types).toEqual(["proposal.created", "proposal.approved", "proposal.applied"]);
    expect(await file(t, flatter())).toMatchObject({ status: 422, body: { code: "stale_version" } }); // it is live now
  });

  it("a rejected proposal is never applied", async () => {
    const t = await bootProposals();
    const id = (await file(t, flatter())).body.id as string;
    const r = await decide(t, id, "reject", who(OWNER), "too aggressive");
    expect(r.body).toMatchObject({ status: "rejected", decisionReason: "too aggressive" });
    expect(await t.engine.proposalApply(id)).toMatchObject({ status: 409, body: { code: "not_approved" } });
    expect(t.engine.campaigns.get("hvac_quote_request")!.config.version).toBe("1.4.0");
  });

  it("refuses to publish an older idea over a newer one, and says why", async () => {
    const t = await bootProposals();
    const older = (await file(t, flatter("1.5.0"))).body.id as string;
    const newer = (await file(t, flatter("1.6.0"))).body.id as string;
    expect((await decide(t, newer, "approve", who(OWNER))).body.apply).toMatchObject({ status: "applied" });
    const r = await decide(t, older, "approve", who(OWNER));
    expect(r.body).toMatchObject({ status: "approved", apply: { status: "failed", error: expect.stringMatching(/stale_base/) } });
    expect(t.engine.campaigns.get("hvac_quote_request")!.config.version).toBe("1.6.0");
    expect((await t.engine.proposalApply(older)).body.apply).toMatchObject({ status: "failed" });
  });

  it("the applied version survives a restart", async () => {
    const t = await bootProposals();
    const id = (await file(t, flatter())).body.id as string;
    await decide(t, id, "approve", who(OWNER));
    const again = await boot(t.project, { db: t.db, nudge: false });
    expect(again.engine.campaigns.get("hvac_quote_request")!.config.version).toBe("1.5.0");
  });

  it("is invisible across tenants", async () => {
    const t = await bootProposals();
    const id = (await file(t, flatter())).body.id as string;
    const other = "22222222-2222-4222-8222-222222222222";
    await t.db.tx((q) => q.query("INSERT INTO tenants (id, name) VALUES ($1, 'other')", [other]));
    expect(((await t.db.tenantTx(other, (q) => q.query("SELECT id FROM documents WHERE id = $1", [id]))) as unknown[])).toHaveLength(0);
  });
});

describe("HTTP", () => {
  it("serves proposals behind the admin key", async () => {
    const t = await bootProposals();
    const server = createHttpServer(t.engine);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const admin = { authorization: "Bearer admin-key-0123456789abc", "content-type": "application/json" };
      expect((await fetch(`${base}/v1/proposals`)).status).toBe(401);
      const made = await fetch(`${base}/v1/proposals`, { method: "POST", headers: admin, body: JSON.stringify({ campaign: flatter(), title: "Soften emergency" }) });
      expect(made.status).toBe(201);
      const p = (await made.json()) as { id: string; title: string; proposedBy: string };
      expect(p).toMatchObject({ title: "Soften emergency", proposedBy: "agent" });
      expect((await (await fetch(`${base}/v1/proposals?status=pending`, { headers: admin })).json() as { proposals: unknown[] }).proposals).toHaveLength(1);
      expect((await fetch(`${base}/v1/proposals/${p.id}`, { headers: admin })).status).toBe(200);
      expect((await fetch(`${base}/v1/proposals/${p.id}/impact`, { method: "POST", headers: admin, body: JSON.stringify({ windowDays: 30 }) })).status).toBe(200);
      const done = await fetch(`${base}/v1/proposals/${p.id}/decision`, { method: "POST", headers: admin, body: JSON.stringify({ decision: "approve", actor: who(OWNER) }) });
      expect(await done.json()).toMatchObject({ status: "approved", apply: { status: "applied" } });
      expect((await fetch(`${base}/v1/proposals/${p.id}/apply`, { method: "POST", headers: admin, body: "{}" })).status).toBe(200);
      expect((await fetch(`${base}/v1/proposals/33333333-3333-4333-8333-333333333333`, { headers: admin })).status).toBe(404);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
