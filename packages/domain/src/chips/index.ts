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
export { Cadence, floorMs } from "./cadencia.js";
export type { CadenceConfig, Rng } from "./cadencia.js";
export { DispatchStore } from "./despacho.js";
export type { DispatchRow, DispatchStoreDeps } from "./despacho.js";
export { dayInTz, ensureDayBalance, remainingBalance } from "./saldo.js";
export { warmupCurve, daysElapsed, RAMP_DAYS } from "./rampa.js";
export { Reaper } from "./reaper.js";
export type { ReaperDeps, ReaperResult } from "./reaper.js";
export { sweepCoverage } from "./cobertura.js";
export type { CoverageDeps, DiscoveredRow } from "./cobertura.js";
export { Assigner, plan } from "./atribuidor.js";
export type { AssignerDeps, GroupAssignmentResult } from "./atribuidor.js";
export { ChipSession } from "./sessao.js";
export type { ChipSessionDeps } from "./sessao.js";
export { ChipRunner } from "./runner.js";
export type { ChipRunnerDeps, ChipSnapshot } from "./runner.js";
export { LaneHeartbeat } from "./heartbeat.js";
export type { HeartbeatDeps } from "./heartbeat.js";
