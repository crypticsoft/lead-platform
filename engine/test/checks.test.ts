import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineLookup } from "@lead-platform/adapters";
import { FacetSchema, type LookupCheck } from "@lead-platform/contracts";
import { AdapterRegistry, type EngineOptions } from "../src/index.js";
import { boot, closeDbs, consent, freshDb, lead, post, writeProject } from "./helpers.js";

afterEach(closeDbs);

const T1 = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type Answer = (check: LookupCheck, value: string) => Promise<string>;
function registry(answer: Answer) {
  const asked: [LookupCheck, string][] = [];
  const r = AdapterRegistry.withBuiltins();
  r.add(defineLookup({
    id: "fake", facet: FacetSchema.parse({ adapterId: "fake", kind: "lookup", title: "Fake lookups" }),
    checks: ["email_mx", "phone_line_type"],
    lookup: async (check, value) => { asked.push([check, value]); return (await answer(check, value)) as never; },
  }));
  return { r, asked };
}
const answers: Answer = async (check) => (check === "email_mx" ? "fail" : "landline");

/** The fixture campaign with email_mx and phone_line_type declared, and dead email sent to review. */
function project(extra: Record<string, unknown> = {}, declare = true) {
  const p = writeProject(extra);
  const file = join(p.dir, "campaign.json");
  const c = JSON.parse(readFileSync(file, "utf8"));
  if (declare) {
    for (const f of c.fields) {
      if (f.key === "email") f.checks = ["email_mx"];
      if (f.key === "phone") f.checks = ["phone_line_type"];
    }
    c.scoring.disqualifiers.push({ id: "dead_email", when: { "derived.emailMx": { eq: "fail" } }, reasonCode: "DQ_EMAIL_UNDELIVERABLE", severity: "soft" });
  }
  writeFileSync(file, JSON.stringify(c));
  return p;
}
const LOOKUPS = { email_mx: { adapter: "fake" }, phone_line_type: { adapter: "fake", timeout: "20ms" } };
const sam = () => lead({ email: "Sam@Example.com" });

const relay = async (answer: Answer, o: EngineOptions = {}) => {
  const f = registry(answer);
  const t = await boot(project({ lookups: LOOKUPS }), { registry: f.r, ...o });
  return { ...t, asked: f.asked };
};

describe("boot", () => {
  it("refuses a declared check that nothing would run, naming each one", async () => {
    await expect(boot(project())).rejects.toThrow(/email_mx[\s\S]*phone_line_type|phone_line_type[\s\S]*email_mx/);
  });

  it("refuses an unknown adapter and one that does not answer the check", async () => {
    await expect(boot(project({ lookups: { email_mx: { adapter: "nope" } } }))).rejects.toThrow(/unknown lookup adapter "nope"/);
    await expect(boot(project({ lookups: { ...LOOKUPS, email_disposable: { adapter: "fake" } } }), { registry: registry(answers).r })).rejects.toThrow(/does not answer email_disposable/);
  });

  it("needs no lookup for the built-in checks", async () => {
    const p = project({}, false);
    const file = join(p.dir, "campaign.json");
    const c = JSON.parse(readFileSync(file, "utf8"));
    for (const f of c.fields) if (f.key === "email") f.checks = ["email_syntax", "email_disposable"];
    writeFileSync(file, JSON.stringify(c));
    await expect(boot(p)).resolves.toBeDefined();
  });
});

describe("intake", () => {
  const preview = async (t: Awaited<ReturnType<typeof relay>>, fields: Record<string, unknown> = sam()) =>
    (await t.engine.ingest("site", { ...post({ fields, ...consent }), dryRun: true })).body as { route: { reasonCodes: string[] } };

  it("asks with the domain and the E.164 number only, and the verdict reaches the decision", async () => {
    const t = await relay(answers);
    const r = await preview(t);
    expect(t.asked.sort()).toEqual([["email_mx", "example.com"], ["phone_line_type", "+15125550142"]]);
    expect(r.route.reasonCodes).toContain("DQ_EMAIL_UNDELIVERABLE");
  });

  it.each([
    ["throws", async () => { throw new Error("down"); }],
    ["never answers", () => new Promise<string>(() => {})],
    ["answers nonsense", async () => "maybe"],
  ] as [string, Answer][])("accepts the lead when the lookup %s", async (_n, answer) => {
    const f = registry(answer);
    const t = await boot(project({ lookups: { email_mx: { adapter: "fake", timeout: "20ms" }, phone_line_type: { adapter: "fake", timeout: "20ms" } } }), { registry: f.r });
    const r = await t.engine.ingest("site", post({ fields: sam(), ...consent }));
    expect(r.status).toBeLessThan(300);
  });

  it("asks nothing for a lead with no email, or one already rejected", async () => {
    const t = await relay(answers);
    await preview(t, lead());
    expect(t.asked.map(([c]) => c)).toEqual(["phone_line_type"]);
    t.asked.length = 0;
    await preview(t, { ...sam(), fax_number: "555" });
    expect(t.asked).toEqual([]);
  });
});

describe("engine mode", () => {
  const bootPg = async (lookups: Record<string, unknown> | undefined, declare = true) => {
    const db = await freshDb();
    const f = registry(answers);
    const p = project({ database: { url: "pglite://memory" }, sources: { site: { preset: "canonical", campaign: "hvac_quote_request", tenant: T1, auth: { apiKey: "web-key-0123456789abcdef" } } }, ...(lookups ? { lookups } : {}) }, declare);
    const t = await boot(p, { db, nudge: false, registry: f.r });
    await db.tx((q) => q.query("INSERT INTO members (id, tenant_id, role, chat_identities) VALUES ($1,$2,'owner','{}')", [OWNER, T1]));
    return { ...t, db, asked: f.asked, campaign: JSON.parse(readFileSync(join(p.dir, "campaign.json"), "utf8")) };
  };

  it("records verdicts on the lead's timeline, and replay reuses them without asking again", async () => {
    const t = await bootPg(LOOKUPS);
    const r = await t.engine.ingest("site", post({ fields: sam(), ...consent }));
    const tl = await t.engine.leadTimeline(T1, r.body.leadId as string);
    const checked = tl.find((e) => e.type === "lead.checked")!;
    expect(checked.payload).toEqual({ results: [{ check: "phone_line_type", field: "phone", result: "landline" }, { check: "email_mx", field: "email", result: "fail" }] });
    t.asked.length = 0;
    const next = structuredClone(t.campaign);
    next.version = "1.5.0";
    next.scoring.disqualifiers = next.scoring.disqualifiers.filter((d: { id: string }) => d.id !== "dead_email");
    const p = await t.engine.proposeChange({ campaign: next as never }, `member:${OWNER}`);
    expect(p.status).toBe(201);
    // Dropping the dead-email rule moves the lead only if replay saw the stored verdict.
    expect((p.body as { impact: { changed: { route: number }; leadsScored: number } }).impact).toMatchObject({ leadsScored: 1, changed: { route: 1 } });
    expect(t.asked).toEqual([]);
  });

  it("refuses a proposal that declares a check this engine cannot run", async () => {
    const t = await bootPg(undefined, false);
    const next = structuredClone(t.campaign);
    next.version = "1.5.0";
    next.fields.find((f: { key: string }) => f.key === "email").checks = ["email_mx"];
    const p = await t.engine.proposeChange({ campaign: next as never }, `member:${OWNER}`);
    expect(p.status).toBe(422);
    expect(JSON.stringify(p.body)).toContain("check_unavailable");
  });
});
