// SOURCE — discriminated union {campaign | quick_blast}.
//
// Travels in the envelope as an OPAQUE METADATA: the queue and the chips do NOT
// branch on it on the send path (they treat the job as opaque). Only the terminal
// feedback is routed by the source back to the producer that generated it.
// (arquitetura.md §Contratos-chave; fila-de-envios.md §O que é)
//
// The discriminant carries the producer's id (campaign_id / blast_id), which is
// also the job's `batch_id` — redundant on purpose so that feedback routing is
// self-contained.

import { z } from "zod";
import { campaignIdSchema, blastIdSchema } from "./ids.js";

/** Campaign source: producer 1, with cooldown and scheduling policy. */
export const sourceCampaignSchema = z.object({
  type: z.literal("campaign"),
  campaign_id: campaignIdSchema,
});
export type SourceCampaign = z.infer<typeof sourceCampaignSchema>;

/** Quick blast source: producer 2 (web), raw msg, free passage. */
export const sourceQuickBlastSchema = z.object({
  type: z.literal("quick_blast"),
  blast_id: blastIdSchema,
});
export type SourceQuickBlast = z.infer<typeof sourceQuickBlastSchema>;

/** Discriminated union by `type`. */
export const sourceSchema = z.discriminatedUnion("type", [
  sourceCampaignSchema,
  sourceQuickBlastSchema,
]);
export type Source = z.infer<typeof sourceSchema>;
