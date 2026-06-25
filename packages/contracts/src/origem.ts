// ORIGEM — união discriminada {campanha | disparo_rapido}.
//
// Viaja no envelope como METADADO OPACO: a fila e os chips NÃO ramificam por
// ela no caminho de envio (tratam o pedido como opaco). Só o feedback terminal
// é roteado pela origem de volta ao producer que a gerou.
// (arquitetura.md §Contratos-chave; fila-de-envios.md §O que é)
//
// A discriminação carrega o id do producer (campanha_id / disparo_id), que
// também é o `batch_id` do pedido — redundante de propósito p/ o roteamento de
// feedback ser auto-contido.

import { z } from "zod";
import { campaignIdSchema, blastIdSchema } from "./ids.js";

/** Origem campanha: producer 1, com cooldown e política de agendamento. */
export const sourceCampaignSchema = z.object({
  type: z.literal("campanha"),
  campaign_id: campaignIdSchema,
});
export type SourceCampaign = z.infer<typeof sourceCampaignSchema>;

/** Origem disparo rápido: producer 2 (web), msg crua, passagem-livre. */
export const sourceQuickBlastSchema = z.object({
  type: z.literal("disparo_rapido"),
  blast_id: blastIdSchema,
});
export type SourceQuickBlast = z.infer<typeof sourceQuickBlastSchema>;

/** União discriminada por `tipo`. */
export const sourceSchema = z.discriminatedUnion("tipo", [
  sourceCampaignSchema,
  sourceQuickBlastSchema,
]);
export type Source = z.infer<typeof sourceSchema>;
