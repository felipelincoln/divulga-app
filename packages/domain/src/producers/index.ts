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

export { idPedidoCampanha, idPedidoDisparo, cicloCooldown } from "./ids.js";

export { processarLink, pedidoRow, prepararPostsCampanha } from "./pipeline.js";
export type { PostPreparado, PrepararResultado } from "./pipeline.js";

export { criarWrapperPort } from "./wrapper-port.js";
export type { WrapperPortDeps } from "./wrapper-port.js";

export {
  abrirLinkStatus,
  fecharLinkStatusFanout,
  semearContagemLinkStatus,
  transicaoFanout,
} from "./link-status.js";
export type { LinkStatusDeps, ReacaoFinal } from "./link-status.js";

export {
  contabilizarTerminalCampanha,
  resolverReservaTerminal,
} from "./campanha-terminal.js";
export type { CampanhaTerminalDeps } from "./campanha-terminal.js";

export {
  contabilizarTerminalDisparo,
  decidirStatusDisparo,
} from "./disparo-terminal.js";
export type {
  DisparoTerminalDeps,
  DisparoStatusAgregado,
} from "./disparo-terminal.js";

export { persistirRecibos } from "./recibos.js";
export type { RecibosDeps } from "./recibos.js";

export { dispararRapido, DisparoInvalidoError } from "./disparo.js";

export { drenarOutbox, iniciarRelay } from "./relay.js";
export type { RelayDeps } from "./relay.js";

export { onInbound, extrairLinkShopee } from "./ingestao.js";
export type { IngestaoDeps, IngestaoResultado } from "./ingestao.js";

export {
  carregarCampanhaSnapshot,
  carregarCampanhaPorGrupoEntrada,
} from "./snapshot.js";

export type {
  PipelineDeps,
  CampanhaSnapshot,
  ProcessarLinkEntrada,
  ProcessarLinkResultado,
  DisparoRapidoEntrada,
  InboundMsg,
  WrapperPort,
} from "./tipos.js";
