// @divulga/domain — módulo MÉTRICAS. metricas.md / 03-api-contratos §7 /
// 01-data-model §11-13.
//
// A camada de RELATÓRIO: lê os sinais públicos das outras camadas (clique,
// comissão, recibo, entregas, captação) e monta os números pro usuário. NÃO
// envia, NÃO decide nada do fluxo — só observa (read-only / agregações).
//
// Cada número vem ROTULADO pela confiabilidade da fonte:
//   - clique  → FIRME    (tempo real, do clique_evento)
//   - comissão→ DEFASADA (reconciliada por conversionId via @divulga/shopee)
//   - recibo  → PISO     (pseudônimo LID, parcial, nunca taxa/%)
// + janela explícita + `nao_atribuido` (órfãos contabilizados, nunca descartados).
//
// Duas frentes:
//  §A reconciliacao — ingere o relatório Shopee → upsert `comissao` IDEMPOTENTE
//                     por conversionId (ao-vivo SUBSTITUÍDA quando valida;
//                     atribuição (campanha,grupo) imutável; sumiço = cancelada;
//                     não-atribuído → balde fora-da-plataforma).
//  §B consultas     — visao-geral, por-campanha, por-grupo, funil (cliques→
//                     comissão), leitores (recibo=PISO), captação (convite).
//
// IMPORTANTE: este index é o barrel PRÓPRIO do módulo (o barrel raiz
// packages/domain/src/index.ts é fiado à parte — vários tracks em paralelo).

// ── Tipos ───────────────────────────────────────────────────────────────────
export type {
  SourceReliability,
  Window,
  Labeled,
  Overview,
  CampaignRow,
  GroupRow,
  ReportByCampaign,
  ReportByGroup,
  Funnel,
  ReaderRow,
  ReadersReport,
  CaptureRow,
  CaptureReport,
} from "./tipos.js";

// ── §A Reconciliação de comissão ─────────────────────────────────────────────
export {
  reconcileCommission,
  registerOffPlatformCommission,
  parseUtmContent,
} from "./reconciliacao.js";
export type {
  ShopeeConversion,
  CommissionReport,
  ReconciliationResult,
  SubIdsParsed,
} from "./reconciliacao.js";

// ── §B Consultas (read-only / agregações) ───────────────────────────────────
export {
  overview,
  byCampaign,
  byGroup,
  funnel,
  readers,
  acquisition,
} from "./consultas.js";
