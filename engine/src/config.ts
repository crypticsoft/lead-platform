import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { RelayConfigSchema, type RelayConfig } from "@lead-platform/contracts";

/** `${VAR}` or `${VAR:-default}`. A missing variable with no default is an error naming the variable, never the value. */
export function interpolate(text: string, env: Record<string, string | undefined>): string {
  const missing: string[] = [];
  const out = text.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_m, name: string, dflt?: string) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (dflt !== undefined) return dflt;
    missing.push(name);
    return "";
  });
  if (missing.length) throw new Error(`missing environment variable(s): ${[...new Set(missing)].join(", ")}`);
  return out;
}

export interface LoadedConfig {
  config: RelayConfig;
  /** Directory the config file lives in; relative paths inside it resolve against this. */
  dir: string;
}

export function parseConfig(yamlText: string, dir: string, env: Record<string, string | undefined> = process.env): LoadedConfig {
  const raw = parse(interpolate(yamlText, env)) as unknown;
  const r = RelayConfigSchema.safeParse(raw);
  if (!r.success) throw new Error(`invalid config:\n${r.error.issues.map((i) => `  ${i.path.join(".") || "config"}: ${i.message}`).join("\n")}`);
  return { config: r.data, dir };
}

export function loadConfig(path: string, env: Record<string, string | undefined> = process.env): LoadedConfig {
  return parseConfig(readFileSync(path, "utf8"), dirname(resolve(path)), env);
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
export function ms(v: string | number): number {
  if (typeof v === "number") return v;
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(v);
  if (!m) throw new Error(`invalid duration "${v}"`);
  return Number(m[1]) * UNITS[m[2]!]!;
}
