// @divulga/domain — CHIPS module. DESIGN §0–§8.
//
// Domain that CONSUMES @divulga/queue (the passive queue), USES @divulga/transport
// and writes the chip tables via @divulga/db. Testable logic here; the RUNNER that
// wires the loop to the real Transport + the queue lives in apps/workers.
//
// Guarantees (bug-doors closed):
//  - dispatch + balance atomic and idempotent by id_pedido (the aoReservar seam);
//  - failover only of NON-dispatched ones (the reaper branches by send_chamado);
//  - deterministic messageId (derivarMessageId);
//  - send_chamado set BEFORE the send (pre/post-send barrier);
//  - cadence floor respected (clock-driven loop, no busy-wait).

export { deriveMessageId } from "./message-id.js";
export { Cadence, floorMs } from "./cadence.js";
export type { CadenceConfig, Rng } from "./cadence.js";
export {
  DispatchStore,
  dispatchesByJobIds,
  messageIdsForBatch,
  countDispatchesSince,
  dispatchReportByBatch,
  dispatchReportByJob,
} from "./dispatch.js";
export type {
  DispatchRow,
  DispatchStoreDeps,
  DispatchByJob,
  DispatchReportRow,
} from "./dispatch.js";
// EVENTS — the per-chip activity log (Registros): writer + read (GC by the worker).
export { recordChipEvent, listChipEvents } from "./events.js";
export type { ChipEventType, RecordChipEventInput, ChipEventRow } from "./events.js";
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
// PARTICIPATION — the chip↔group membership transitions on chip_group (discovery + drop).
export { ensureChipParticipates, clearChipParticipation } from "./participation.js";
// STORE — the single owner of the chip + chip_auth tables (record lifecycle + read).
export {
  listChips,
  getChip,
  createChip,
  updateChip,
  enableChip,
  disableChip,
  archiveChip,
  deleteChip,
  markConnecting,
  discardSessionCred,
  persistSessionState,
  advanceWarmupRamp,
  readChipAuthRow,
  writeChipAuthRow,
  discardChipAuth,
  setChipGroupAdmin,
  listChipGroups,
  setChipGroupEligibility,
  listGroupCoverage,
  setPrimaryPin,
  chipHealthRows,
} from "./store.js";
export type {
  JitterInput,
  CreateChipInput,
  UpdateChipInput,
  MarkConnectingResult,
  WarmupAdvance,
  ChipAuthBlob,
  ChipGroupRow,
  CurateItem,
  CoverageStatus,
  GroupCoverageRow,
  ChipHealth,
} from "./store.js";
