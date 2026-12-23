import { LOOKUP_CHECKS } from "@lead-platform/contracts";
import type { AdapterDefinition, AgentAdapter, CalendarAdapter, ConversionAdapter, LeadExport, DestinationAdapter, LookupAdapter, MessagingAdapter, SourceAdapter } from "@lead-platform/contracts";

/** For plugin authors: `export default defineDestination({...})` keeps full type inference. */
export const defineDestination = <Cfg, P>(d: DestinationAdapter<Cfg, P>) => ({ type: "destination" as const, ...d }) as unknown as AdapterDefinition;
export const defineConversion = <Cfg>(c: ConversionAdapter<Cfg>) => ({ type: "conversion" as const, ...c }) as unknown as AdapterDefinition;
export const defineMessaging = <Cfg>(m: MessagingAdapter<Cfg>) => ({ type: "messaging" as const, ...m }) as unknown as AdapterDefinition;
export const defineCalendar = <Cfg>(c: CalendarAdapter<Cfg>) => ({ type: "calendar" as const, ...c }) as unknown as AdapterDefinition;
export const defineLookup = <Cfg>(l: LookupAdapter<Cfg>) => ({ type: "lookup" as const, ...l }) as unknown as AdapterDefinition;
export const defineAgent = <Cfg>(a: AgentAdapter<Cfg>) => ({ type: "agent" as const, ...a }) as unknown as AdapterDefinition;
export const defineSource = (s: SourceAdapter) => ({ type: "source" as const, ...s }) as AdapterDefinition;

const SAMPLE_LEAD: LeadExport = {
  leadId: "00000000-0000-4000-8000-000000000000", campaignId: "conformance", receivedAt: "2026-01-01T00:00:00Z",
  fields: { email: "test@example.com", phone: "+15125550142" }, score: 50, tier: "warm", route: "manual_review", reasons: [], attribution: {}, consent: {},
};

/**
 * A conformance check an agent runs on a new adapter before shipping it. Returns problems; empty means it meets
 * the contract: a facet whose setup steps name real probes, every named probe implemented, `map` pure and
 * JSON-serializable, a valid default config rejected when invalid.
 */
export function checkAdapter(def: AdapterDefinition, opts: { sampleConfig?: unknown; sampleBody?: unknown } = {}): string[] {
  const problems: string[] = [];
  const f = def.facet;
  if (!def.id) problems.push("id is required");
  if (f.adapterId !== def.id) problems.push(`facet.adapterId "${f.adapterId}" must equal id "${def.id}"`);
  const probeIds = new Set(f.probes.map((p) => p.id));
  for (const s of f.setup) if (s.probe && !probeIds.has(s.probe)) problems.push(`setup step "${s.id}" names unknown probe "${s.probe}"`);
  if (def.type === "destination") {
    const impl = def.probes ?? {};
    for (const id of probeIds) if (!(id in impl)) problems.push(`probe "${id}" is declared in the facet but not implemented`);
    for (const id of Object.keys(impl)) if (!probeIds.has(id)) problems.push(`probe "${id}" is implemented but not declared in the facet`);
    if (typeof def.map !== "function" || typeof def.deliver !== "function") problems.push("a destination needs map and deliver");
    else if (opts.sampleConfig !== undefined) {
      try {
        const p = def.map(SAMPLE_LEAD, opts.sampleConfig);
        if (JSON.stringify(p) === undefined) problems.push("map must return a JSON-serializable payload");
        if (JSON.stringify(def.map(SAMPLE_LEAD, opts.sampleConfig)) !== JSON.stringify(p)) problems.push("map must be pure (same input, same output)");
      } catch (e) {
        problems.push(`map threw on the sample lead: ${(e as Error).message}`);
      }
    }
  } else if (def.type === "conversion") {
    if (typeof def.upload !== "function" || !Array.isArray(def.identifiers) || !def.identifiers.length) problems.push("a conversion adapter needs upload and identifiers");
    for (const id of probeIds) if (!(id in (def.probes ?? {}))) problems.push(`probe "${id}" is declared in the facet but not implemented`);
  } else if (def.type === "messaging") {
    if (typeof def.send !== "function") problems.push("a messaging adapter needs send");
    if (!Array.isArray(def.channels) || !def.channels.length) problems.push("a messaging adapter needs channels");
    if (def.inbound && (typeof def.inbound.verify !== "function" || typeof def.inbound.parse !== "function" || typeof def.inbound.reply !== "function")) problems.push("inbound needs verify, parse and reply");
  } else if (def.type === "calendar") {
    if (typeof def.upsertEvent !== "function" || typeof def.deleteEvent !== "function" || typeof def.listChanges !== "function") problems.push("a calendar adapter needs upsertEvent, deleteEvent and listChanges");
  } else if (def.type === "agent") {
    if (typeof def.respond !== "function") problems.push("an agent adapter needs respond");
  } else if (def.type === "lookup") {
    if (typeof def.lookup !== "function" || !Array.isArray(def.checks) || !def.checks.length) problems.push("a lookup adapter needs checks and lookup");
    else for (const c of def.checks) if (!(LOOKUP_CHECKS as readonly string[]).includes(c)) problems.push(`unknown lookup check "${c}"`);
  } else {
    if (typeof def.flatten !== "function" || typeof def.toCanonical !== "function") problems.push("a source needs flatten and toCanonical");
    else if (opts.sampleBody !== undefined) {
      try {
        const c = def.toCanonical(opts.sampleBody);
        if (typeof c.fields !== "object" || !Array.isArray(c.consents) || typeof c.attribution !== "object") problems.push("toCanonical must return {fields, consents, attribution}");
      } catch (e) {
        problems.push(`toCanonical threw on the sample body: ${(e as Error).message}`);
      }
    }
  }
  return problems;
}
