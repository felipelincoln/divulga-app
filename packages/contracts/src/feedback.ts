// TERMINAL FEEDBACK chip ↔ queue and queue → producer.
//
// "ack = delivered; terminal nack = not_delivered" — the two outcomes of the
// chip↔queue contract. The queue is agnostic (returns the terminal by job_id); the
// producer reacts (campaign closes/releases the cooldown; blast aggregates by batch_id).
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
// FEEDBACK chip → queue — the consumer (chip) closes the job in the queue.
//   ack  = delivered      → the chip confirmed the send (WhatsApp ack).
//   nack = not_delivered  → DEFINITIVE send failure (with a reason).
// NB: dropping a group due to overflow/invalid membership is NOT a nack — the job
// returns to the lane (ack/nack is only for a terminal outcome). (orquestracao-chips.md §Consumo)
// ───────────────────────────────────────────────────────────────────────────
export const chipAckSchema = z.object({
  type: z.literal("ack"),
  job_id: jobIdSchema,
  terminal: z.literal("delivered"),
  // Lease token of the claim being acked. CAS in the queue: a late ack from an
  // expired-then-reclaimed lease updates 0 rows (anti-ABA). (dispatch redesign)
  lease_id: z.string(),
});
export type ChipAck = z.infer<typeof chipAckSchema>;

export const chipNackSchema = z.object({
  type: z.literal("nack"),
  job_id: jobIdSchema,
  terminal: z.literal("not_delivered"),
  reason: z.string(), // definitive send failure
  // Lease token of the claim being nacked (same anti-ABA CAS as ack).
  lease_id: z.string(),
});
export type ChipNack = z.infer<typeof chipNackSchema>;

/** The terminal feedback the consumer signals to the queue (ack | nack). */
export const feedbackChipQueueSchema = z.discriminatedUnion("type", [
  chipAckSchema,
  chipNackSchema,
]);
export type FeedbackChipQueue = z.infer<typeof feedbackChipQueueSchema>;

// ───────────────────────────────────────────────────────────────────────────
// FEEDBACK queue → producer — the queue reports the terminal state to whoever
// produced it, routed by `source`. "Nothing is lost silently": every COVERED job
// ends in delivered or not_delivered. (fila-de-envios.md §Estado terminal/§Feedback)
//
//   cause:
//     consumer_ack       — delivered via chip ack
//     consumer_nack      — not_delivered via definitive failure (nack)
//     cancelled          — not_delivered via producer cancellation
//     dispatch_uncertain — delivered closed by the reaper (crashed post-send; likely)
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
  // batch_id + source give the producer everything to route/aggregate the feedback.
  batch_id: batchIdSchema,
  source: sourceSchema,
  state: terminalStateSchema,
  cause: feedbackCauseSchema,
  reason: z.string().optional(),
  terminalized_at: z.date(),
});
export type TerminalFeedback = z.infer<typeof terminalFeedbackSchema>;

// ───────────────────────────────────────────────────────────────────────────
// DISPATCH RECORD — the OWNING map job_id ↔ messageId ↔ batch_id, written
// (durable commit) BEFORE the send. Exposed to controls (revoke by messageId) and
// to metrics (attribution). send_called separates pre/post-send in the reaper.
// (orquestracao-chips.md §Consumo; 01-data-model.md §10 despacho)
// ───────────────────────────────────────────────────────────────────────────
export const dispatchRecordSchema = z.object({
  job_id: jobIdSchema,
  account_id: accountIdSchema,
  chip_id: chipIdSchema, // the NUMBER that dispatched — job pinned to it
  message_id: messageIdSchema, // deterministically derived from the job_id
  batch_id: batchIdSchema,
  send_called: z.boolean(), // marked just before invoking the transport
  ack_received: z.boolean(),
  dispatched_at: z.date(),
});
export type DispatchRecord = z.infer<typeof dispatchRecordSchema>;

// ───────────────────────────────────────────────────────────────────────────
// CANCELLATION (producer → queue) — cancel(job_id) or batch by batch_id.
// Transition pending → cancelled → terminal not_delivered (compare-and-set).
// (fila-de-envios.md §Cancelamento)
// ───────────────────────────────────────────────────────────────────────────
export const cancelJobSchema = z.object({
  type: z.literal("job_id"),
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
