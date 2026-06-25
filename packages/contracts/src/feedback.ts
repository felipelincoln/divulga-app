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
  accountIdSchema,
  jobIdSchema,
  messageIdSchema,
} from "./ids.js";
import { sourceSchema } from "./source.js";
import { terminalStateSchema } from "./enums.js";

// ───────────────────────────────────────────────────────────────────────────
// FEEDBACK chip → fila — o consumidor (chip) fecha o pedido na fila.
//   ack  = entregue      → o chip confirmou o envio (ack do WhatsApp).
//   nack = nao_entregue  → falha DEFINITIVA de envio (com motivo).
// NB: largar grupo por overflow/membership inválida NÃO é nack — o pedido volta
// à raia (o ack/nack é só p/ desfecho terminal). (orquestracao-chips.md §Consumo)
// ───────────────────────────────────────────────────────────────────────────
export const chipAckSchema = z.object({
  type: z.literal("ack"),
  job_id: jobIdSchema,
  terminal: z.literal("delivered"),
});
export type ChipAck = z.infer<typeof chipAckSchema>;

export const chipNackSchema = z.object({
  type: z.literal("nack"),
  job_id: jobIdSchema,
  terminal: z.literal("not_delivered"),
  reason: z.string(), // falha definitiva de envio
});
export type ChipNack = z.infer<typeof chipNackSchema>;

/** O feedback terminal que o consumidor sinaliza à fila (ack | nack). */
export const feedbackChipQueueSchema = z.discriminatedUnion("type", [
  chipAckSchema,
  chipNackSchema,
]);
export type FeedbackChipQueue = z.infer<typeof feedbackChipQueueSchema>;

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
export const FEEDBACK_CAUSE = [
  "consumer_ack",
  "consumer_nack",
  "cancelled",
  "dispatch_uncertain",
] as const;
export const feedbackCauseSchema = z.enum(FEEDBACK_CAUSE);
export type FeedbackCause = z.infer<typeof feedbackCauseSchema>;

export const terminalFeedbackSchema = z.object({
  job_id: jobIdSchema,
  account_id: accountIdSchema,
  // batch_id + origem dão ao producer tudo p/ rotear/agregar o feedback.
  batch_id: batchIdSchema,
  source: sourceSchema,
  state: terminalStateSchema,
  cause: feedbackCauseSchema,
  reason: z.string().optional(),
  terminalized_at: z.date(),
});
export type TerminalFeedback = z.infer<typeof terminalFeedbackSchema>;

// ───────────────────────────────────────────────────────────────────────────
// REGISTRO DE DESPACHO — o mapa DONO id_pedido ↔ messageId ↔ batch_id, gravado
// (commit durável) ANTES do envio. Exposto a controles (revoke por messageId) e
// a métricas (atribuição). send_chamado separa pré/pós-envio no reaper.
// (orquestracao-chips.md §Consumo; 01-data-model.md §10 despacho)
// ───────────────────────────────────────────────────────────────────────────
export const dispatchRecordSchema = z.object({
  job_id: jobIdSchema,
  account_id: accountIdSchema,
  chip_id: chipIdSchema, // o NÚMERO que despachou — pedido preso a ele
  message_id: messageIdSchema, // derivado deterministicamente do id_pedido
  batch_id: batchIdSchema,
  send_called: z.boolean(), // marcado logo antes de invocar o transporte
  ack_received: z.boolean(),
  dispatched_at: z.date(),
});
export type DispatchRecord = z.infer<typeof dispatchRecordSchema>;

// ───────────────────────────────────────────────────────────────────────────
// CANCELAMENTO (producer → fila) — cancel(id_pedido) ou lote por batch_id.
// Transição pendente → cancelado → terminal nao_entregue (compare-and-set).
// (fila-de-envios.md §Cancelamento)
// ───────────────────────────────────────────────────────────────────────────
export const cancelJobSchema = z.object({
  type: z.literal("id_pedido"),
  job_id: jobIdSchema,
});
export const cancelBatchSchema = z.object({
  type: z.literal("batch_id"),
  batch_id: batchIdSchema,
});
export const cancellationSchema = z.discriminatedUnion("type", [
  cancelJobSchema,
  cancelBatchSchema,
]);
export type Cancellation = z.infer<typeof cancellationSchema>;
