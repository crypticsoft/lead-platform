import { z } from "zod";

/** The canonical lead as destinations see it. Adapters map this to a provider payload; they never read the store. */
export const LeadExportSchema = z.object({
  leadId: z.uuid(),
  campaignId: z.string(),
  receivedAt: z.string(), // ISO 8601
  fields: z.record(z.string(), z.unknown()),
  score: z.number().int(),
  tier: z.string(),
  route: z.string(),
  reasons: z.array(z.string()).default([]),
  /** Ad click ids and UTM values, saved at capture; the revenue loop needs them. */
  attribution: z
    .object({
      gclid: z.string().optional(),
      fbclid: z.string().optional(),
      ttclid: z.string().optional(),
      gbraid: z.string().optional(),
      wbraid: z.string().optional(),
      msclkid: z.string().optional(),
      li_fat_id: z.string().optional(),
      clickAt: z.string().optional(),
      utm: z.record(z.string(), z.string()).optional(),
    })
    .default({}),
  /** Consent evidence travels with the lead, so a destination can show what the person agreed to. */
  consent: z
    .record(
      z.string(),
      z.object({
        granted: z.boolean(),
        textVersion: z.string(),
        /** sha256 of the exact text shown, so the recorded text cannot drift from the shown text. */
        textHash: z.string().optional(),
        /** Server-authored, never taken from the payload. */
        grantedAt: z.string().optional(),
        ip: z.string().nullable().optional(),
        userAgent: z.string().nullable().optional(),
        pageUrl: z.string().nullable().optional(),
        source: z.string().optional(),
      }),
    )
    .default({}),
});
export type LeadExport = z.infer<typeof LeadExportSchema>;
