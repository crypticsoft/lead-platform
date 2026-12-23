import { ScoringSpecSchema, type ScoringSpec } from "@lead-platform/contracts";
import { validateCondition } from "./condition.js";

export type Params = Record<string, unknown>;
export type Registry = Readonly<Record<string, unknown>>; // spec id -> raw spec

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function mergeParams(base: Params, over: Params, path = "params", strict = false): Params {
  const out: Params = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (strict && !(k in base)) throw new Error(`${path}.${k}: overlay may only change declared parameters`);
    out[k] = isObj(v) && isObj(base[k]) ? mergeParams(base[k] as Params, v, `${path}.${k}`, strict) : v;
  }
  return out;
}

/** Follow `extends`: params merge child-over-parent; scoring, tiers, routing and flags come from the nearest spec that defines them. */
export function resolveSpec(id: string, registry: Registry): ScoringSpec {
  const seen = new Set<string>();
  const chain: ScoringSpec[] = [];
  for (let cur: string | undefined = id; cur; ) {
    if (seen.has(cur)) throw new Error(`extends cycle at ${cur}`);
    seen.add(cur);
    if (!(cur in registry)) throw new Error(`unknown spec ${cur}`);
    const spec = ScoringSpecSchema.parse(registry[cur]);
    chain.push(spec);
    cur = spec.extends;
  }
  const merged = chain.slice(0, -1).reduceRight<ScoringSpec>((parent, child) => ({
    ...parent,
    ...child,
    params: mergeParams(parent.params, child.params),
    scoring: child.scoring ?? parent.scoring,
    tiers: child.tiers ?? parent.tiers,
    routing: child.routing ?? parent.routing,
    flags: child.flags ?? parent.flags,
  }), chain[chain.length - 1]!);
  return merged;
}

/** Replace "$params.a.b" strings anywhere in `node` with the parameter's value. */
function substitute(node: unknown, params: Params): unknown {
  if (typeof node === "string" && node.startsWith("$params.")) {
    let cur: unknown = params;
    for (const part of node.slice("$params.".length).split(".")) {
      if (!isObj(cur) || !(part in cur)) throw new Error(`unknown parameter ${node}`);
      cur = cur[part];
    }
    return cur;
  }
  if (Array.isArray(node)) return node.map((x) => substitute(x, params));
  if (isObj(node)) return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, substitute(v, params)]));
  return node;
}

export interface Compiled {
  id: string;
  spec: ScoringSpec; // $params resolved
  paramsHash: string;
}

/** Resolve extends, apply a tenant overlay (parameters only), substitute parameters, validate every condition. */
export function compile(id: string, registry: Registry, overlay: Params = {}): Compiled {
  const resolved = resolveSpec(id, registry);
  const params = mergeParams(resolved.params, overlay, "overlay", true);
  const spec = substitute({ ...resolved, params }, params) as ScoringSpec;
  const conds = [
    ...(spec.scoring?.terms.flatMap((t) => t.cases.map((c) => c.when)) ?? []),
    ...(spec.scoring?.adjustments.map((a) => a.when) ?? []),
    ...(spec.routing?.flatMap((r) => (r.when ? [r.when] : [])) ?? []),
    ...Object.values(spec.flags ?? {}),
  ];
  conds.forEach((c) => validateCondition(c));
  if (spec.scoring?.combine === "weighted") {
    for (const t of spec.scoring.terms) {
      const w = t.weight ?? 1;
      if (typeof w !== "number" || !Number.isInteger(w) || w < 0) throw new Error(`term ${t.id}: weight must be a non-negative integer`);
    }
  }
  return { id, spec, paramsHash: stableHash(params) };
}

/** Deterministic, order-independent FNV-1a over canonical JSON (a fingerprint, not a security hash). */
function stableHash(v: unknown): string {
  const canon = (x: unknown): string =>
    Array.isArray(x) ? `[${x.map(canon).join(",")}]` : isObj(x) ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canon(x[k])}`).join(",")}}` : JSON.stringify(x);
  let h = 0x811c9dc5;
  for (const ch of canon(v)) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
