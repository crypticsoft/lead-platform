import { z } from "zod";

/** Result of one destination delivery call (plan: "One delivery engine"). */
export const OutcomeSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    remoteId: z.string().optional(), // lands in external_refs
    revision: z.string().optional(),
  }),
  z.object({
    ok: z.literal(false),
    retry: z.boolean(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    error: z.string(),
  }),
]);

export type Outcome = z.infer<typeof OutcomeSchema>;
