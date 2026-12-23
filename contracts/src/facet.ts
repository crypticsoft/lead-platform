import { z } from "zod";

/**
 * A facet is what an adapter ships beside its code: what it needs, how to set it up, how to prove it works, and
 * what it costs. Setup and doctor agents work from facets; a step turns green only when its probe passes.
 */
export const ProbeSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  /** "read" probes never write to the outside system. */
  effect: z.enum(["read", "write"]).default("read"),
});

export const FacetSchema = z.object({
  adapterId: z.string().min(1),
  kind: z.enum(["source", "lookup", "destination", "messaging", "calendar", "agent"]),
  title: z.string().min(1),
  needs: z.array(z.object({ id: z.string(), summary: z.string(), secret: z.boolean().default(false) })).default([]),
  scopes: z.array(z.string()).default([]),
  setup: z.array(z.object({ id: z.string(), summary: z.string(), probe: z.string().optional() })).default([]),
  probes: z.array(ProbeSchema).default([]),
  /** Cost per call in micro-dollars; 0 for free. Paid lookups go through the two-phase spend gate. */
  costMicroUsd: z.number().int().nonnegative().default(0),
  cacheTtlSec: z.number().int().nonnegative().optional(),
  /** Data-source registry ids this adapter reads or writes. */
  dataSources: z.array(z.string()).default([]),
});
export type Facet = z.infer<typeof FacetSchema>;
