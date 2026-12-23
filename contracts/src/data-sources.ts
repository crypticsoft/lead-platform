import { z } from "zod";

/**
 * The reviewed registry of where data comes from. External data can fill fields, but it never decides and never
 * creates consent: the kernel checks `allowedUses` before every send, export or enrichment call.
 */
export const DATA_KINDS = {
  A: "lead submission",
  B: "reference lookup",
  C: "paid enrichment",
  D: "customer system",
  E: "ad platform",
} as const;

export const USES = ["score", "route", "text", "email", "call", "export", "ad_upload", "enrich"] as const;
export type Use = (typeof USES)[number];

export const DataSourceSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_.-]*$/),
  kind: z.enum(["A", "B", "C", "D", "E"]),
  adapterKind: z.enum(["source", "lookup", "destination"]),
  label: z.string().min(1),
  /** Where the provider's terms live, for the human who reviews the entry. */
  termsUrl: z.string().url().optional(),
  /** Whether the raw values may be stored, or only derived facts. */
  storage: z.enum(["raw", "derived_only", "none"]),
  allowedUses: z.array(z.enum(USES)),
  /** True only after a person has read the provider's terms and agreed these fields. */
  reviewed: z.boolean(),
  notes: z.string().optional(),
});
export type DataSource = z.infer<typeof DataSourceSchema>;

export const DataSourceRegistrySchema = z.object({
  version: z.number().int().positive(),
  sources: z.array(DataSourceSchema),
});
export type DataSourceRegistry = z.infer<typeof DataSourceRegistrySchema>;
