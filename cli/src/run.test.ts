import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./run.js";

const REPO = new URL("../../", import.meta.url).pathname;
const io = (cwd = REPO, now = () => Date.parse("2026-12-20T00:00:00Z")) => ({ cwd, now });
const exec = async (argv: string[], cwd?: string) => {
  const lines: string[] = [];
  const code = await run(argv, (l) => lines.push(l), io(cwd));
  return { code, text: lines.join("\n"), lines };
};

const tmp = () => mkdtempSync(join(tmpdir(), "lp-cli-"));
const CSV = [
  "id,source,service_interest,budget,message,zip,received_at",
  "a,google_lsa,emergency,2500,No AC and it is 112 outside,85326,2026-12-19T00:00:00Z",
  "b,cold_import,,,,10001,2026-01-01T00:00:00Z",
  '"c, quoted",web_form,replacement,"$1,500",,85396,2026-12-18T00:00:00Z',
].join("\n");

describe("cli usage", () => {
  it("prints usage with no command and rejects unknown ones", async () => {
    expect((await exec([])).code).toBe(0);
    expect((await exec(["nope"])).code).toBe(2);
  });
});

describe("score (no server, no database)", () => {
  it("scores a CSV with a pack and explains why", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "leads.csv"), CSV);
    const r = await exec(["score", join(dir, "leads.csv"), "--pack", "hvac@1", "--packs", "packs", "--explain"]);
    expect(r.code).toBe(0);
    expect(r.lines[0]).toBe("id,score,tier,route,hard_rule,recurringServiceCandidate,why");
    expect(r.lines[1]).toMatch(/^a,\d+,hot,auto_dispatch,,false,/);
    expect(r.lines[1]).toContain("urgency=1");
    expect(r.lines[2]).toMatch(/^b,/);
    expect(r.lines[3]).toMatch(/^"c, quoted",/);
  });
  it("applies a service-area overlay: out-of-area leads are hard-rejected", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "leads.csv"), CSV);
    const r = await exec(["score", join(dir, "leads.csv"), "--pack", "hvac@1", "--packs", "packs", "--service-area", "85326", "--format", "json"]);
    const rows = JSON.parse(r.text) as { id: string; tier: string; hardRule: string | null }[];
    expect(rows.find((x) => x.id === "a")?.hardRule).toBeNull();
    expect(rows.find((x) => x.id === "c, quoted")).toMatchObject({ tier: "rejected", hardRule: "out_of_service_area" });
  });
  it("reads JSONL and reports usage errors without throwing", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "l.jsonl"), '{"id":"x","source":"referral","serviceInterest":"maintenance","budget":6000}\n');
    const r = await exec(["score", join(dir, "l.jsonl"), "--pack", "plumbing@1", "--packs", "packs"]);
    expect(r.code).toBe(0);
    expect(r.lines[1]).toMatch(/^x,/);
    expect((await exec(["score"])).code).toBe(2);
    expect((await exec(["score", "x.csv", "--pack", "nope@1", "--packs", "packs"])).text).toMatch(/error:/);
  });
});

describe("replay (no server, no database)", () => {
  const proposal = (extra: string) => {
    const d = tmp();
    mkdirSync(join(d, "p"));
    writeFileSync(join(d, "p", "scoring.yaml"), `id: hvac@2\nextends: hvac@1\nparams:\n${extra}\n`);
    writeFileSync(join(d, "leads.csv"), CSV);
    return d;
  };
  it("shows what a lower hot threshold would change", async () => {
    const d = proposal("  thresholds: { hot: 40, warm: 30, cool: 20, rejected: 0 }");
    const r = await exec(["replay", "--leads", join(d, "leads.csv"), "--baseline", "hvac@1", "--proposed", join(d, "p"), "--packs", "packs"]);
    expect(r.code).toBe(0);
    const rep = JSON.parse(r.text);
    expect(rep).toMatchObject({ baseline: "hvac@1", proposed: "hvac@2", leads: 3 });
    expect(rep.changed).toBeGreaterThan(0);
    expect(Object.keys(rep.tierMoves).length).toBeGreaterThan(0);
  });
  it("reports no change for an identical proposal, and filters with --since", async () => {
    const d = proposal("  thresholds: { hot: 78, warm: 58, cool: 35, rejected: 0 }");
    const base = ["replay", "--leads", join(d, "leads.csv"), "--baseline", "hvac@1", "--proposed", join(d, "p"), "--packs", "packs"];
    expect(JSON.parse((await exec(base)).text)).toMatchObject({ leads: 3, changed: 0 });
    expect(JSON.parse((await exec([...base, "--since", "30d", "--now", "2026-12-20T00:00:00Z"])).text).leads).toBe(2);
  });
});
