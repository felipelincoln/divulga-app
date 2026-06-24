// FEEDBACK TERMINAL chip ↔ fila e fila → producer.
//
// "ack = entregue; nack terminal = não_entregue" — as duas saídas do contrato
// chip↔fila. A fila é agnóstica (devolve o terminal por id_pedido); o producer
// reage (campanha fecha/libera cooldown; disparo agrega por batch_id).
// (fila-de-envios.md §Conversa; orquestracao-chips.md §Conversa; arquitetura.md
// §Contratos-chave "Feedback").

import { z } from "zod";
import {
  batchIdSchema,
  chipIdSchema,
  contaIdSchema,
  idPedidoSchema,
  messageIdSchema,
} from "./ids.js";
import { origemSchema } from "./origem.js";
import { estadoTerminalSchema } from "./enums.js";

// ───────────────────────────────────────────────────────────────────────────
// FEEDBACK chip → fila — o consumidor (chip) fecha o pedido na fila.
//   ack  = entregue      → o chip confirmou o envio (ack do WhatsApp).
//   nack = nao_entregue  → falha DEFINITIVA de envio (com motivo).
// NB: largar grupo por overflow/membership inválida NÃO é nack — o pedido volta
// à raia (o ack/nack é só p/ desfecho terminal). (orquestracao-chips.md §Consumo)
// ───────────────────────────────────────────────────────────────────────────
export const chipAckSchema = z.object({
  tipo: z.literal("ack"),
  id_pedido: idPedidoSchema,
  terminal: z.literal("entregue"),
});
export type ChipAck = z.infer<typeof chipAckSchema>;

export const chipNackSchema = z.object({
  tipo: z.literal("nack"),
  id_pedido: idPedidoSchema,
  terminal: z.literal("nao_entregue"),
  motivo: z.string(), // falha definitiva de envio
});
export type ChipNack = z.infer<typeof chipNackSchema>;

/** O feedback terminal que o consumidor sinaliza à fila (ack | nack). */
export const feedbackChipFilaSchema = z.discriminatedUnion("tipo", [
  chipAckSchema,
  chipNackSchema,
]);
export type FeedbackChipFila = z.infer<typeof feedbackChipFilaSchema>;

// ───────────────────────────────────────────────────────────────────────────
// FEEDBACK fila → producer — a fila reporta o estado terminal a quem produziu,
// roteado pela `origem`. "Nada se perde calado": todo pedido COBERTO termina em
// entregue ou nao_entregue. (fila-de-envios.md §Estado terminal/§Feedback)
//
//   causa:
//     ack_consumidor   — entregue por ack do chip
//     nack_consumidor  — nao_entregue por falha definitiva (nack)
//     cancelado        — nao_entregue por cancelamento do producer
//     despacho_incerto — entregue fechado pelo reaper (caiu pós-send; provável)
// ───────────────────────────────────────────────────────────────────────────
export const FEEDBACK_CAUSA = [
  "ack_consumidor",
  "nack_consumidor",
  "cancelado",
  "despacho_incerto",
] as const;
export const feedbackCausaSchema = z.enum(FEEDBACK_CAUSA);
export type FeedbackCausa = z.infer<typeof feedbackCausaSchema>;

export const feedbackTerminalSchema = z.object({
  id_pedido: idPedidoSchema,
  conta_id: contaIdSchema,
  // batch_id + origem dão ao producer tudo p/ rotear/agregar o feedback.
  batch_id: batchIdSchema,
  origem: origemSchema,
  estado: estadoTerminalSchema,
  causa: feedbackCausaSchema,
  motivo: z.string().optional(),
  terminalizado_em: z.date(),
});
export type FeedbackTerminal = z.infer<typeof feedbackTerminalSchema>;

// ───────────────────────────────────────────────────────────────────────────
// REGISTRO DE DESPACHO — o mapa DONO id_pedido ↔ messageId ↔ batch_id, gravado
// (commit durável) ANTES do envio. Exposto a controles (revoke por messageId) e
// a métricas (atribuição). send_chamado separa pré/pós-envio no reaper.
// (orquestracao-chips.md §Consumo; 01-data-model.md §10 despacho)
// ───────────────────────────────────────────────────────────────────────────
export const registroDespachoSchema = z.object({
  id_pedido: idPedidoSchema,
  conta_id: contaIdSchema,
  chip_id: chipIdSchema, // o NÚMERO que despachou — pedido preso a ele
  message_id: messageIdSchema, // derivado deterministicamente do id_pedido
  batch_id: batchIdSchema,
  send_chamado: z.boolean(), // marcado logo antes de invocar o transporte
  ack_recebido: z.boolean(),
  despachado_em: z.date(),
});
export type RegistroDespacho = z.infer<typeof registroDespachoSchema>;

// ───────────────────────────────────────────────────────────────────────────
// CANCELAMENTO (producer → fila) — cancel(id_pedido) ou lote por batch_id.
// Transição pendente → cancelado → terminal nao_entregue (compare-and-set).
// (fila-de-envios.md §Cancelamento)
// ───────────────────────────────────────────────────────────────────────────
export const cancelPedidoSchema = z.object({
  tipo: z.literal("id_pedido"),
  id_pedido: idPedidoSchema,
});
export const cancelBatchSchema = z.object({
  tipo: z.literal("batch_id"),
  batch_id: batchIdSchema,
});
export const cancelamentoSchema = z.discriminatedUnion("tipo", [
  cancelPedidoSchema,
  cancelBatchSchema,
]);
export type Cancelamento = z.infer<typeof cancelamentoSchema>;
