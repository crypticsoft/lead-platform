import type { Condition } from "@lead-platform/contracts";

export type Ctx = Readonly<Record<string, unknown>>;

const OPS = new Set(["eq", "neq", "in", "nin", "not_in", "gte", "gt", "lte", "lt", "exists", "is_number", "contains", "contains_any", "matches"]);
const COMBINATORS = new Set(["all", "any", "not"]);

const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");
const lower = (v: unknown) => String(v).toLowerCase();

/** Throws on any shape the language does not define: unknown operators are errors, never ignored. */
export { read as readFact };
export function validateCondition(c: unknown, path = "when"): void {
  if (typeof c !== "object" || c === null || Array.isArray(c)) throw new Error(`${path}: condition must be an object`);
  for (const [key, val] of Object.entries(c)) {
    if (key === "all" || key === "any") {
      if (!Array.isArray(val)) throw new Error(`${path}.${key}: must be a list`);
      val.forEach((x, i) => validateCondition(x, `${path}.${key}[${i}]`));
    } else if (key === "not") {
      validateCondition(val, `${path}.not`);
    } else {
      if (COMBINATORS.has(key)) throw new Error(`${path}: bad combinator ${key}`);
      if (typeof val !== "object" || val === null || Array.isArray(val)) throw new Error(`${path}.${key}: expected {operator: operand}`);
      for (const op of Object.keys(val)) if (!OPS.has(op)) throw new Error(`${path}.${key}: unknown operator "${op}"`);
    }
  }
}

const REGEX_CACHE = new Map<string, RegExp>();
/** Patterns come from reviewed campaign config, never from a lead. */
function regex(src: string): RegExp {
  let r = REGEX_CACHE.get(src);
  if (!r) REGEX_CACHE.set(src, (r = new RegExp(src)));
  return r;
}

/** `fields.zip` reads ctx.fields.zip; a literal key in ctx wins. */
function read(ctx: Ctx, key: string): unknown {
  if (key in ctx) return ctx[key];
  let cur: unknown = ctx;
  for (const part of key.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function test(op: string, fact: unknown, operand: unknown): boolean {
  switch (op) {
    case "eq":
      return fact === operand;
    case "neq":
      return fact !== operand;
    case "nin":
      return Array.isArray(operand) && !operand.includes(fact);
    case "matches":
      return typeof fact === "string" && typeof operand === "string" && regex(operand).test(fact);
    case "exists":
      return present(fact) === operand;
    case "is_number":
      return (typeof fact === "number" && !Number.isNaN(fact)) === operand;
    case "gte":
      return typeof fact === "number" && fact >= (operand as number);
    case "gt":
      return typeof fact === "number" && fact > (operand as number);
    case "lte":
      return typeof fact === "number" && fact <= (operand as number);
    case "lt":
      return typeof fact === "number" && fact < (operand as number);
    case "in":
      return present(fact) && Array.isArray(operand) && operand.includes(fact);
    // A missing fact, or no list to check against, is "no constraint", not a violation.
    case "not_in":
      return present(fact) && Array.isArray(operand) && operand.length > 0 && !operand.includes(fact);
    case "contains":
      if (Array.isArray(fact)) return fact.includes(operand);
      return present(fact) && present(operand) && lower(fact).includes(lower(operand));
    case "contains_any":
      return (
        present(fact) &&
        Array.isArray(operand) &&
        operand.some((k) => present(k) && lower(fact).includes(lower(k)))
      );
    default:
      throw new Error(`unknown operator ${op}`);
  }
}

/** `c` must already have its `$params` references resolved. */
export function evalCondition(c: Condition, ctx: Ctx): boolean {
  return Object.entries(c).every(([key, val]) => {
    if (key === "all") return (val as Condition[]).every((x) => evalCondition(x, ctx));
    if (key === "any") return (val as Condition[]).some((x) => evalCondition(x, ctx));
    if (key === "not") return !evalCondition(val as Condition, ctx);
    return Object.entries(val as Record<string, unknown>).every(([op, operand]) => test(op, read(ctx, key), operand));
  });
}
