// @divulga/domain — módulo PRODUCERS. campanha.md / disparo-rapido.md /
// ingestao.md / fila-de-envios.md / montagem-do-post.md.
//
// A PONTE entre os mecanismos prontos (@divulga/shopee, montagem, @divulga/db) e
// o substrato @divulga/queue. SÓ ESCREVE: resolve, reserva, monta, grava
// pedido+outbox. Nunca puxa da fila (isso é o módulo chips). 4 frentes:
//
//  §1 pipeline   — processarLink: resolve → dedup por produto → fan-out por grupo
//                  (reserva atômica → monta → pedido+outbox na MESMA tx).
//  §2 link-status— abrirLinkStatus / fecharLinkStatusFanout: reação MONOTÔNICA.
//  §3 disparo    — dispararRapido: passagem-livre (sem cooldown/política).
//  §4 relay      — drenarOutbox / iniciarRelay: outbox→fila at-least-once.
//  §5 ingestao   — onInbound: echo-guard → dedup cross-chip → pipeline → reação.
//
// Garantias: id_pedido determinístico (campanha/disparo); reserva de cooldown
// atômica (ON CONFLICT DO NOTHING) e idempotente por ciclo; dedup por produto
// canônico e por ingestao_dedup; pedido+outbox na mesma tx; relay idempotente
// respeitando tombstone; reação monotônica.

export { campaignJobId, blastJobId, cooldownCycle } from "./ids.js";

export { processLink, jobRow, prepareCampaignPosts } from "./pipeline.js";
export type { PreparedPost, PrepareResult } from "./pipeline.js";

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
