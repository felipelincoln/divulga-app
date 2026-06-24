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

export { derivarMessageId } from "./message-id.js";
export { Cadencia, pisoMs } from "./cadencia.js";
export type { CadenciaConfig, Rng } from "./cadencia.js";
export { DespachoStore } from "./despacho.js";
export type { DespachoRow, DespachoStoreDeps } from "./despacho.js";
export { diaNoFuso, garantirSaldoDia, saldoRestante } from "./saldo.js";
export { curvaAquecimento, diasDecorridos, DIAS_RAMPA } from "./rampa.js";
export { Reaper } from "./reaper.js";
export type { ReaperDeps, ReaperResultado } from "./reaper.js";
export { varrerCobertura } from "./cobertura.js";
export type { CoberturaDeps, DescobertoRow } from "./cobertura.js";
export { Atribuidor, planejar } from "./atribuidor.js";
export type { AtribuidorDeps, AtribuicaoGrupoResultado } from "./atribuidor.js";
export { SessaoChip } from "./sessao.js";
export type { SessaoChipDeps } from "./sessao.js";
export { ChipRunner } from "./runner.js";
export type { ChipRunnerDeps, ChipSnapshot } from "./runner.js";
export { HeartbeatRaia } from "./heartbeat.js";
export type { HeartbeatDeps } from "./heartbeat.js";
