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
import { campanhaIdSchema, disparoIdSchema } from "./ids.js";

/** Origem campanha: producer 1, com cooldown e política de agendamento. */
export const origemCampanhaSchema = z.object({
  tipo: z.literal("campanha"),
  campanha_id: campanhaIdSchema,
});
export type OrigemCampanha = z.infer<typeof origemCampanhaSchema>;

/** Origem disparo rápido: producer 2 (web), msg crua, passagem-livre. */
export const origemDisparoRapidoSchema = z.object({
  tipo: z.literal("disparo_rapido"),
  disparo_id: disparoIdSchema,
});
export type OrigemDisparoRapido = z.infer<typeof origemDisparoRapidoSchema>;

/** União discriminada por `tipo`. */
export const origemSchema = z.discriminatedUnion("tipo", [
  origemCampanhaSchema,
  origemDisparoRapidoSchema,
]);
export type Origem = z.infer<typeof origemSchema>;
