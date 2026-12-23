import { z } from "zod";

/** A tenant's link to an outside system. Secrets live in the vault; the row holds only a reference. */
export const ConnectionSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  provider: z.string().min(1), // "hubspot", "meta", "google-ads", "twilio", ...
  /** A rep's own calendar is a user connection; the company's HubSpot or ad account is a workspace one. */
  scopeKind: z.enum(["user", "workspace"]),
  vaultRef: z.string().min(1),
});
export type Connection = z.infer<typeof ConnectionSchema>;

/** One identity table for every remote record the platform has written or read. */
export const ExternalRefSchema = z.object({
  id: z.uuid(),
  connectionId: z.uuid(),
  objectType: z.string().min(1), // "contact", "deal", "lead", "event"
  remoteId: z.string().min(1),
  revision: z.string().optional(),
  tombstone: z.boolean().default(false),
});
export type ExternalRef = z.infer<typeof ExternalRefSchema>;
