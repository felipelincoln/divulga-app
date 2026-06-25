// SHARED status enums — the canonical vocabulary that crosses the producer ↔
// queue ↔ chips ↔ transport boundaries.
//
// Source of truth: fila-de-envios.md §"Estado terminal", arquitetura.md
// §"Contratos-chave" / §"Garantias", orquestracao-chips.md §"Resiliência",
// 03-api-contratos.md §"Status por grupo", 01-data-model.md §7/§10.
//
// Convention: each enum exports (a) the `as const` tuple of values, (b) the Zod
// schema, and (c) the derived TS type — for reuse in both validation and code.

import { z } from "zod";

// ───────────────────────────────────────────────────────────────────────────
// SOURCE — which producer generated the job. OPAQUE metadata: the queue and the
// chips do NOT branch on it on the send path; only the terminal feedback is routed
// by source back to the producer. (arquitetura.md §Contratos-chave)
// ───────────────────────────────────────────────────────────────────────────
export const SOURCE_TYPE = ["campaign", "quick_blast"] as const;
export const sourceTypeSchema = z.enum(SOURCE_TYPE);
export type SourceType = z.infer<typeof sourceTypeSchema>;

// ───────────────────────────────────────────────────────────────────────────
// JOB STATE (in the queue) — `pending` is the cancellable umbrella;
// `delivered`/`not_delivered` are the terminals; `cancelled` transitions to
// the not_delivered terminal. (fila-de-envios.md §Estado terminal)
// ───────────────────────────────────────────────────────────────────────────
export const JOB_STATE = [
  "pending",
  "cancelled",
  "delivered",
  "not_delivered",
] as const;
export const jobStateSchema = z.enum(JOB_STATE);
export type JobState = z.infer<typeof jobStateSchema>;

// Operational SUB-STATE within `pending` (fila-de-envios.md §Raias/Gating;
// 01-data-model.md §7 column sub_estado).
//   awaiting_window      — window/interval gating has not released yet (not eligible)
//   awaiting_coverage    — lane with no consumer (discovered group / no chip); waits indefinitely
//   eligible             — released and visible, not yet pulled
//   on_lease             — pulled by a consumer under lease (invisible to the rest)
export const JOB_SUB_STATE = [
  "awaiting_window",
  "awaiting_coverage",
  "eligible",
  "on_lease",
] as const;
export const jobSubStateSchema = z.enum(JOB_SUB_STATE);
export type JobSubState = z.infer<typeof jobSubStateSchema>;

// ───────────────────────────────────────────────────────────────────────────
// TERMINAL STATE — the outcome the queue reports to the producer.
// ack = delivered; terminal nack = not_delivered. (fila-de-envios.md §Conversa)
// ───────────────────────────────────────────────────────────────────────────
export const TERMINAL_STATE = ["delivered", "not_delivered"] as const;
export const terminalStateSchema = z.enum(TERMINAL_STATE);
export type TerminalState = z.infer<typeof terminalStateSchema>;

// ───────────────────────────────────────────────────────────────────────────
// GROUP STATUS — what campaign/blast expose in the UI per group, aggregating the
// terminal feedback + operational states. (03-api-contratos.md §PAYLOADS,
// §1 log, §2 disparo)
//   delivered            — ✅ terminal
//   not_delivered        — ❌ terminal (definitive failure or cancelled)
//   awaiting_coverage    — group discovered / no eligible chip yet
//   in_cooldown          — barred by the cooldown reservation (campaign only)
//   discovered           — no chip participates in the group (flagged to the user)
// ───────────────────────────────────────────────────────────────────────────
export const GROUP_STATUS = [
  "delivered",
  "not_delivered",
  "awaiting_coverage",
  "in_cooldown",
  "discovered",
] as const;
export const groupStatusSchema = z.enum(GROUP_STATUS);
export type GroupStatus = z.infer<typeof groupStatusSchema>;

// ───────────────────────────────────────────────────────────────────────────
// DISPATCH PHASE — separates pre-send from post-send in the dead-number reaper.
// `send_called` is marked RIGHT BEFORE invoking the transport.
// (orquestracao-chips.md §Resiliência; arquitetura.md §Despacho)
//   not_dispatched — job still free for failover (no dispatch record)
//   dispatched     — durable commit written (bound to the number), send NOT yet called
//   send_called    — transport invoked; a crash now ⇒ uncertain dispatch (closes delivered)
// ───────────────────────────────────────────────────────────────────────────
export const DISPATCH_PHASE = [
  "not_dispatched",
  "dispatched",
  "send_called",
] as const;
export const dispatchPhaseSchema = z.enum(DISPATCH_PHASE);
export type DispatchPhase = z.infer<typeof dispatchPhaseSchema>;

// ───────────────────────────────────────────────────────────────────────────
// CHIP SESSION STATE — derived from onQr/onOpen/onLoggedOut + parked.
// (integracao-zap.md §Sessão / §Resiliência; 01-data-model.md §1)
// ───────────────────────────────────────────────────────────────────────────
export const SESSION_STATE = [
  "disconnected",
  "qr_pending",
  "open",
  "logged_out",
  "parked",
] as const;
export const sessionStateSchema = z.enum(SESSION_STATE);
export type SessionState = z.infer<typeof sessionStateSchema>;

// ───────────────────────────────────────────────────────────────────────────
// DISCONNECT CLASS — buckets of the close statusCode. (integracao-zap.md
// §Resiliência & ban)
//   terminal    — 401/403/device_removed: do NOT reconnect, discard creds, request QR
//   replaced    — 440 connectionReplaced: reconnect at most 1×, else alarm
//   restart     — 515 restartRequired: reconnect immediately
//   transient   — 408/428/503/500 badSession: exp. backoff (60s cap) + jitter
// ───────────────────────────────────────────────────────────────────────────
export const DISCONNECT_CLASS = [
  "terminal",
  "replaced",
  "restart",
  "transient",
] as const;
export const disconnectClassSchema = z.enum(DISCONNECT_CLASS);
export type DisconnectClass = z.infer<typeof disconnectClassSchema>;

// ───────────────────────────────────────────────────────────────────────────
// SYNCHRONOUS SEND ERROR — the transport refuses synchronously, no ack, no consume.
// (integracao-zap.md §Envio)
//   NotConnected      — socket is not `open` (closed/reconnecting/parked)
//   NotParticipant    — the number no longer participates in the group (left/removed)
//   SendFailed        — raw sendMessage failure (other)
// ───────────────────────────────────────────────────────────────────────────
export const SEND_ERROR = ["NotConnected", "NotParticipant", "SendFailed"] as const;
export const sendErrorSchema = z.enum(SEND_ERROR);
export type SendError = z.infer<typeof sendErrorSchema>;

// ───────────────────────────────────────────────────────────────────────────
// GROUP READ ERROR — read via ADMIN chip (groupInviteCode/groupMetadata) for the
// invite router. Synchronous refusal, no effect. (roteador-de-convite.md
// §Conversa com "Transporte/zap"; integracao-zap.md §Gaps versão-sensível)
//   NotConnected — socket is not `open` (closed/reconnecting/parked)
//   NotAdmin     — this number is not an admin in the group (groupInviteCode rejects)
//   NoCode       — groupInviteCode returned empty (no code available)
//   ReadFailed   — raw read failure (groupMetadata/groupInviteCode, other)
// ───────────────────────────────────────────────────────────────────────────
export const GROUP_READ_ERROR = [
  "NotConnected",
  "NotAdmin",
  "NoCode",
  "ReadFailed",
] as const;
export const groupReadErrorSchema = z.enum(GROUP_READ_ERROR);
export type GroupReadError = z.infer<typeof groupReadErrorSchema>;
