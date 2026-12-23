import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { compile, qualify, replay, type Params } from "@lead-platform/kernel";
import { csvLine } from "./csv.js";
import { parseLeads } from "./leads.js";
import { loadRegistry, withProposed } from "./packs.js";

const COMMANDS = ["score", "replay"] as const;
export const USAGE = [
  "usage: lead-platform <command>",
  "  score <file.csv|.jsonl> --pack <id> [--packs <dir>] [--service-area 85326,85396] [--param path=json] [--explain] [--format csv|json]",
  "  replay --leads <file> --baseline <id> --proposed <dir> [--packs <dir>] [--since 90d] [--now <iso>]",
].join("\n");

export interface Io {
  cwd: string;
  /** Wall clock for `--since`, injectable for tests. */
  now(): number;
}
const realIo = (): Io => ({ cwd: process.cwd(), now: () => Date.now() });

const setPath = (o: Params, path: string, v: unknown) => {
  const parts = path.split(".");
  let cur = o;
  for (const p of parts.slice(0, -1)) cur = (cur[p] ??= {}) as Params;
  cur[parts.at(-1)!] = v;
};
const overlayFrom = (serviceArea: string | undefined, params: string[] = []): Params => {
  const overlay: Params = {};
  if (serviceArea) overlay.serviceArea = serviceArea.split(",").map((z) => z.trim()).filter(Boolean);
  for (const p of params) {
    const i = p.indexOf("=");
    if (i < 1) throw new Error(`--param wants path=json, got ${p}`);
    setPath(overlay, p.slice(0, i), JSON.parse(p.slice(i + 1)));
  }
  return overlay;
};
const sinceMs = (s: string): number => {
  const m = /^(\d+)([dh])$/.exec(s);
  if (!m) throw new Error(`--since wants 90d or 12h, got ${s}`);
  return Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000);
};
const packsDirOf = (given: string | undefined, io: Io) => {
  const dir = resolve(io.cwd, given ?? "packs");
  if (!existsSync(dir)) throw new Error(`packs directory not found: ${dir} (use --packs)`);
  return dir;
};

function score(argv: string[], out: (l: string) => void, io: Io): number {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { pack: { type: "string" }, packs: { type: "string" }, "service-area": { type: "string" }, param: { type: "string", multiple: true }, explain: { type: "boolean" }, format: { type: "string", default: "csv" } },
  });
  const file = positionals[0];
  if (!file || !values.pack) throw new Error("score needs <file> and --pack <id>");
  const registry = loadRegistry(packsDirOf(values.packs, io));
  const compiled = compile(values.pack, registry, overlayFrom(values["service-area"], values.param));
  const path = resolve(io.cwd, file);
  const leads = parseLeads(readFileSync(path, "utf8"), path);
  const results = leads.map((l) => ({ id: l.id, q: qualify(compiled, l.facts) }));

  if (values.format === "json") {
    out(JSON.stringify(results.map(({ id, q }) => ({ id, score: q.score, tier: q.tier, route: q.route.kind, queue: q.route.queue, hardRule: q.hardRule, flags: q.flags, reasons: q.reasons, ...(values.explain ? { terms: q.terms } : {}) })), null, 2));
    return 0;
  }
  out(csvLine(["id", "score", "tier", "route", "hard_rule", ...Object.keys(results[0]?.q.flags ?? {}), ...(values.explain ? ["why"] : [])]));
  for (const { id, q } of results) {
    out(csvLine([id, q.score, q.tier, q.route.kind, q.hardRule ?? "", ...Object.values(q.flags), ...(values.explain ? [q.reasons.join("; ")] : [])]));
  }
  return 0;
}

function replayCmd(argv: string[], out: (l: string) => void, io: Io): number {
  const { values } = parseArgs({
    args: argv,
    options: { leads: { type: "string" }, baseline: { type: "string" }, proposed: { type: "string" }, packs: { type: "string" }, since: { type: "string" }, now: { type: "string" }, "service-area": { type: "string" }, param: { type: "string", multiple: true } },
  });
  if (!values.leads || !values.baseline || !values.proposed) throw new Error("replay needs --leads, --baseline and --proposed");
  const installed = loadRegistry(packsDirOf(values.packs, io));
  const { registry: layered, ids } = withProposed(installed, resolve(io.cwd, values.proposed));
  const overlay = overlayFrom(values["service-area"], values.param);
  const baseline = compile(values.baseline, installed, overlay); // what is live now
  const proposed = compile(ids[0]!, layered, overlay); // what is being proposed

  const path = resolve(io.cwd, values.leads);
  let leads = parseLeads(readFileSync(path, "utf8"), path);
  if (values.since) {
    const now = values.now ? Date.parse(values.now) : io.now();
    const from = now - sinceMs(values.since);
    leads = leads.filter((l) => !l.receivedAt || Date.parse(l.receivedAt) >= from);
  }
  out(JSON.stringify({ baseline: baseline.id, proposed: proposed.id, ...replay(baseline, proposed, leads) }, null, 2));
  return 0;
}

export async function run(argv: string[], out: (line: string) => void, io: Io = realIo()): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd) { out(USAGE); return 0; }
  if (!(COMMANDS as readonly string[]).includes(cmd)) { out(USAGE); return 2; }
  try {
    if (cmd === "score") return score(rest, out, io);
    return replayCmd(rest, out, io);
  } catch (e) {
    out(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}
