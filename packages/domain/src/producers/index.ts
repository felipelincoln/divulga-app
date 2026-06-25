// @divulga/domain — PRODUCERS module. campanha.md / disparo-rapido.md /
// ingestao.md / fila-de-envios.md / montagem-do-post.md.
//
// The BRIDGE between the ready-made mechanisms (@divulga/shopee, assembly,
// @divulga/db) and the @divulga/queue substrate. WRITE-ONLY: resolves, reserves,
// assembles, writes job+outbox. Never pulls from the queue (that's the chips
// module). 5 fronts:
//
//  §1 pipeline   — processLink: resolve → dedup by product → fan-out by group
//                  (atomic reservation → assemble → job+outbox in the SAME tx).
//  §2 link-status— openLinkStatus / closeLinkStatusFanout: MONOTONIC reaction.
//  §3 blast      — blastQuick: free passage (no cooldown/policy).
//  §4 relay      — drainOutbox / startRelay: outbox→queue at-least-once.
//  §5 ingestion  — onInbound: echo-guard → cross-chip dedup → pipeline → reaction.
//
// Guarantees: deterministic job_id (campaign/blast); atomic cooldown reservation
// (ON CONFLICT DO NOTHING) idempotent per cycle; dedup by canonical product and
// by ingestion_dedup; job+outbox in the same tx; idempotent relay respecting the
// tombstone; monotonic reaction.

export { campaignJobId, blastJobId, cooldownCycle } from "./ids.js";

export { processLink, jobRow, prepareCampaignPosts } from "./pipeline.js";
export type { PreparedPost, PrepareResult } from "./pipeline.js";

export { firstWindowOpen, advanceRound, restampRounds } from "./schedule.js";
export type { ScheduleWindow } from "./schedule.js";

export { createWrapperPort } from "./wrapper-port.js";
export type { WrapperPortDeps } from "./wrapper-port.js";

export {
  openLinkStatus,
  closeLinkStatusFanout,
  seedLinkStatusCount,
  fanoutTransition,
} from "./link-status.js";
export type { LinkStatusDeps, FinalReaction } from "./link-status.js";

export {
  countCampaignTerminal,
  resolveTerminalReservation,
} from "./campaign-terminal.js";
export type { CampaignTerminalDeps } from "./campaign-terminal.js";

export {
  countBlastTerminal,
  decideBlastStatus,
} from "./blast-terminal.js";
export type {
  BlastTerminalDeps,
  BlastAggregateStatus,
} from "./blast-terminal.js";

export { persistReceipts } from "./receipts.js";
export type { ReceiptsDeps } from "./receipts.js";

export { blastQuick, InvalidBlastError } from "./blast.js";

export { drainOutbox, startRelay } from "./relay.js";
export type { RelayDeps } from "./relay.js";

export { onInbound, extractShopeeLink } from "./ingestion.js";
export type { IngestionDeps, IngestionResult } from "./ingestion.js";

export {
  loadCampaignSnapshot,
  loadCampaignByEntryGroup,
  loadCampaignsByEntryGroup,
} from "./snapshot.js";

export type {
  PipelineDeps,
  CampaignSnapshot,
  ProcessLinkInput,
  ProcessLinkResult,
  QuickBlastInput,
  InboundMsg,
  WrapperPort,
} from "./types.js";
