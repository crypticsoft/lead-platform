import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BUILTIN_CONVERSIONS, BUILTIN_DESTINATIONS, BUILTIN_MESSAGING, BUILTIN_SOURCES, checkAdapter } from "@lead-platform/adapters";
import type { AdapterDefinition, AgentAdapter, CalendarAdapter, ConversionAdapter, DestinationAdapter, LookupAdapter, MessagingAdapter, SourceAdapter } from "@lead-platform/contracts";

type Dest = DestinationAdapter<any, any>;

/**
 * Where adapters live. The engine ships a few (generic/canonical/Google Ads/Typeform sources, webhook/log/mock
 * destinations); everything else is a plugin file an agent drops in `plugins/`:
 *
 *   import { defineDestination } from "@lead-platform/adapters";
 *   export default defineDestination({ id: "my-crm", facet, validate, map, deliver, probes });
 *
 * A plugin that fails `checkAdapter` is refused at boot with the reasons, so a bad adapter never half-loads.
 */
export class AdapterRegistry {
  private readonly sources = new Map<string, SourceAdapter>();
  private readonly destinations = new Map<string, Dest>();
  private readonly messaging = new Map<string, MessagingAdapter<any>>();
  private readonly calendars = new Map<string, CalendarAdapter<any>>();
  private readonly lookups = new Map<string, LookupAdapter<any>>();
  private readonly conversions = new Map<string, ConversionAdapter<any>>();
  private readonly agents = new Map<string, AgentAdapter<any>>();
  readonly loaded: { id: string; type: AdapterDefinition["type"]; origin: string }[] = [];

  static withBuiltins(): AdapterRegistry {
    const r = new AdapterRegistry();
    for (const d of [...BUILTIN_SOURCES.map((s) => ({ type: "source" as const, ...s })), ...BUILTIN_DESTINATIONS, ...BUILTIN_MESSAGING, ...BUILTIN_CONVERSIONS]) r.add(d as AdapterDefinition, "builtin");
    return r;
  }

  add(def: AdapterDefinition, origin = "code"): void {
    const problems = checkAdapter(def);
    if (problems.length) throw new Error(`adapter "${def.id}" (${origin}) refused: ${problems.join("; ")}`);
    const table = def.type === "source" ? this.sources : def.type === "messaging" ? this.messaging : def.type === "calendar" ? this.calendars : def.type === "lookup" ? this.lookups : def.type === "agent" ? this.agents : def.type === "conversion" ? this.conversions : this.destinations;
    if (table.has(def.id) && origin !== "builtin") {
      // A plugin may replace a built-in on purpose, but two plugins with one id is a mistake.
      const prior = this.loaded.find((l) => l.id === def.id && l.type === def.type);
      if (prior && prior.origin !== "builtin") throw new Error(`adapter "${def.id}" is defined twice (${prior.origin} and ${origin})`);
    }
    if (def.type === "source") this.sources.set(def.id, def);
    else if (def.type === "messaging") this.messaging.set(def.id, def);
    else if (def.type === "calendar") this.calendars.set(def.id, def);
    else if (def.type === "lookup") this.lookups.set(def.id, def);
    else if (def.type === "agent") this.agents.set(def.id, def);
    else if (def.type === "conversion") this.conversions.set(def.id, def);
    else this.destinations.set(def.id, def as Dest);
    this.loaded.push({ id: def.id, type: def.type, origin });
  }

  /** Load every `.js`/`.mjs` file in a directory; each default export is one adapter or an array of them. */
  async loadDir(dir: string): Promise<void> {
    for (const f of readdirSync(dir).filter((f) => /\.(m?js)$/.test(f)).sort()) {
      const mod = (await import(pathToFileURL(resolve(join(dir, f))).href)) as { default?: unknown };
      const list = Array.isArray(mod.default) ? mod.default : mod.default ? [mod.default] : [];
      if (!list.length) throw new Error(`plugin ${f} has no default export`);
      for (const d of list) this.add(d as AdapterDefinition, f);
    }
  }

  source(id: string): SourceAdapter | undefined {
    return this.sources.get(id);
  }
  destination(id: string): Dest | undefined {
    return this.destinations.get(id);
  }
  messagingAdapter(id: string): MessagingAdapter<any> | undefined {
    return this.messaging.get(id);
  }
  calendarAdapter(id: string): CalendarAdapter<any> | undefined {
    return this.calendars.get(id);
  }
  lookupAdapter(id: string): LookupAdapter<any> | undefined {
    return this.lookups.get(id);
  }
  conversionAdapter(id: string): ConversionAdapter<any> | undefined {
    return this.conversions.get(id);
  }
  agentAdapter(id: string): AgentAdapter<any> | undefined {
    return this.agents.get(id);
  }
  list(): { agents: string[]; lookups: string[]; sources: string[]; destinations: string[]; messaging: string[]; calendar: string[]; conversions: string[] } {
    return { sources: [...this.sources.keys()], destinations: [...this.destinations.keys()], messaging: [...this.messaging.keys()], calendar: [...this.calendars.keys()], lookups: [...this.lookups.keys()], agents: [...this.agents.keys()], conversions: [...this.conversions.keys()] };
  }
}
