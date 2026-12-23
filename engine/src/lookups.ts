import type { CheckResult, FetchLike, LookupAdapter, LookupCheck, RelayConfig } from "@lead-platform/contracts";
import { LINE_TYPES, LOOKUP_CHECKS } from "@lead-platform/contracts";
import type { CompiledCampaign } from "@lead-platform/kernel";
import { ms } from "./config.js";
import type { AdapterRegistry } from "./registry.js";

export interface LookupBinding { adapter: LookupAdapter<any>; config: unknown; timeoutMs: number }
export type Lookups = ReadonlyMap<LookupCheck, LookupBinding>;
export interface LookupRuntime { lookups: Lookups; fetch: FetchLike; now: () => number }

/** The configured lookups, and everything wrong with them. */
export function bindLookups(config: RelayConfig, registry: AdapterRegistry): { lookups: Lookups; problems: string[] } {
  const lookups = new Map<LookupCheck, LookupBinding>();
  const problems: string[] = [];
  for (const [check, l] of Object.entries(config.lookups) as [LookupCheck, NonNullable<RelayConfig["lookups"][LookupCheck]>][]) {
    const adapter = registry.lookupAdapter(l.adapter);
    if (!adapter) { problems.push(`lookups.${check}: unknown lookup adapter "${l.adapter}" (loaded: ${registry.list().lookups.join(", ") || "none"})`); continue; }
    if (!adapter.checks.includes(check)) { problems.push(`lookups.${check}: adapter "${adapter.id}" does not answer ${check}`); continue; }
    for (const m of adapter.validate?.(l.config) ?? []) problems.push(`lookups.${check}: ${m}`);
    lookups.set(check, { adapter, config: l.config, timeoutMs: ms(l.timeout) });
  }
  return { lookups, problems };
}

/** Checks a campaign declares that nothing would run. A campaign with any of these must not go live. */
export function unrunnableChecks(c: CompiledCampaign, lookups: Lookups): string[] {
  return c.config.fields.flatMap((f) =>
    (f.checks ?? [])
      .filter((check) => (check === "email_mx" || check === "phone_line_type") && !lookups.has(check))
      .map((check) => `field "${f.key}" declares check "${check}" but no lookup is configured for it (set lookups.${check})`),
  );
}

async function ask(b: LookupBinding, check: LookupCheck, value: string, rt: LookupRuntime): Promise<CheckResult["result"]> {
  const signal = AbortSignal.timeout(b.timeoutMs);
  // The race holds the deadline even for an adapter that ignores the signal.
  const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
  try {
    const r = await Promise.race([b.adapter.lookup(check, value, { fetch: rt.fetch, now: rt.now, signal }, b.config), late]);
    const allowed: readonly string[] = check === "phone_line_type" ? LINE_TYPES : ["pass", "fail"];
    return allowed.includes(r) ? r : "unknown";
  } catch {
    return "unknown";
  }
}

/** Run the declared checks that have a lookup, on normalized values. */
export async function runLookups(c: CompiledCampaign, fields: Record<string, unknown>, rt: LookupRuntime): Promise<CheckResult[]> {
  const jobs = c.config.fields.flatMap((f) =>
    LOOKUP_CHECKS.filter((check) => f.checks?.includes(check)).flatMap((check) => {
      const b = rt.lookups.get(check);
      const raw = fields[f.key];
      if (!b || typeof raw !== "string" || !raw) return [];
      const value = check === "phone_line_type" ? raw : raw.split("@")[1] ?? "";
      return [ask(b, check, value, rt).then((result): CheckResult => ({ check, field: f.key, result }))];
    }),
  );
  return Promise.all(jobs);
}
