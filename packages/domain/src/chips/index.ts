// @divulga/domain — módulo CHIPS. DESIGN §0–§8.
//
// Domínio que CONSOME @divulga/queue (a fila passiva), USA @divulga/transport e
// escreve as tabelas de chip via @divulga/db. Lógica testável aqui; o RUNNER que
// liga o loop ao Transport real + à fila vive em apps/workers.
//
// Garantias (bug-doors fechados):
//  - despacho + saldo atômicos e idempotentes por id_pedido (seam aoReservar);
//  - failover só de NÃO-despachados (reaper ramifica por send_chamado);
//  - messageId determinístico (derivarMessageId);
//  - send_chamado set ANTES do send (barreira pré/pós-envio);
//  - piso de cadência respeitado (loop dirigido por relógio, sem busy-wait).

export { deriveMessageId } from "./message-id.js";
export { Cadence, floorMs } from "./cadence.js";
export type { CadenceConfig, Rng } from "./cadence.js";
export { DispatchStore } from "./dispatch.js";
export type { DispatchRow, DispatchStoreDeps } from "./dispatch.js";
export { dayInTz, ensureDayBalance, remainingBalance } from "./balance.js";
export { warmupCurve, daysElapsed, RAMP_DAYS } from "./ramp.js";
export { Reaper } from "./reaper.js";
export type { ReaperDeps, ReaperResult } from "./reaper.js";
export { sweepCoverage } from "./coverage.js";
export type { CoverageDeps, DiscoveredRow } from "./coverage.js";
export { Assigner, plan } from "./assigner.js";
export type { AssignerDeps, GroupAssignmentResult } from "./assigner.js";
export { ChipSession } from "./session.js";
export type { ChipSessionDeps } from "./session.js";
export { ChipRunner } from "./runner.js";
export type { ChipRunnerDeps, ChipSnapshot } from "./runner.js";
export { LaneHeartbeat } from "./heartbeat.js";
export type { HeartbeatDeps } from "./heartbeat.js";
