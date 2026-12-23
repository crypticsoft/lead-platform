import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import type { Registry } from "@lead-platform/kernel";

/** Every `<dir>/<pack>/scoring.yaml` becomes a spec, keyed by the `id` inside it (e.g. `hvac@1`). */
export function loadRegistry(packsDir: string): Record<string, unknown> {
  const registry: Record<string, unknown> = {};
  for (const entry of readdirSync(packsDir, { withFileTypes: true })) {
    const file = join(packsDir, entry.name, "scoring.yaml");
    if (entry.isDirectory() && existsSync(file)) {
      const spec = parse(readFileSync(file, "utf8")) as { id?: string };
      if (spec?.id) registry[spec.id] = spec;
    }
  }
  return registry;
}

/** A proposed spec directory, layered over the installed packs (it may replace one by id). */
export function withProposed(base: Registry, proposedDir: string): { registry: Registry; ids: string[] } {
  const file = join(proposedDir, "scoring.yaml");
  if (!existsSync(file)) throw new Error(`no scoring.yaml in ${proposedDir}`);
  const spec = parse(readFileSync(file, "utf8")) as { id?: string };
  if (!spec?.id) throw new Error(`${file} has no id`);
  return { registry: { ...base, [spec.id]: spec }, ids: [spec.id] };
}
