import type { DataSourceRegistry, Use } from "@lead-platform/contracts";

export type UseCheck = { ok: true } | { ok: false; sourceId: string; reason: "unknown_source" | "unreviewed" | "use_not_allowed" };

/**
 * Before every send, export or enrichment call: is each field's source allowed this use?
 * Prospect data can score but cannot be texted or exported; an unreviewed source is not allowed anything.
 */
export function allowedUses(registry: DataSourceRegistry, sourceIds: readonly string[], use: Use): UseCheck {
  const byId = new Map(registry.sources.map((s) => [s.id, s]));
  for (const id of sourceIds) {
    const s = byId.get(id);
    if (!s) return { ok: false, sourceId: id, reason: "unknown_source" };
    if (!s.reviewed) return { ok: false, sourceId: id, reason: "unreviewed" };
    if (!s.allowedUses.includes(use)) return { ok: false, sourceId: id, reason: "use_not_allowed" };
  }
  return { ok: true };
}
