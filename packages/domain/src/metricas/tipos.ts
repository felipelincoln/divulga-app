// @divulga/domain — módulo MÉTRICAS: tipos.
//
// Fonte de comportamento: /Users/felipe/Repos/divulga/metricas.md +
// planejamento/03-api-contratos.md §7 (Métricas) + 01-data-model.md §11-13.
//
// A camada de relatório LÊ os sinais públicos das outras camadas e monta os
// números. Não envia, não decide nada do fluxo — só observa (read-only). Cada
// número vem ROTULADO pela confiabilidade da fonte, porque as fontes têm
// naturezas diferentes:
//
//   - Clique  (redirector próprio)  → FIRME    (tempo real, todo tap)
//   - Comissão (Shopee, reconciliada)→ DEFASADA (validação ~D+1, paga no mês seguinte)
//   - Recibo  (transporte)          → PISO     (parcial, pseudônimo LID, nunca taxa)
//
// E sempre com JANELA explícita + `nao_atribuido` (órfãos contabilizados, nunca
// descartados calado).

// ────────────────────────────────────────────────────────────────────────────
// Confiabilidade da fonte
// ────────────────────────────────────────────────────────────────────────────

/**
 * Rótulo de confiabilidade que acompanha CADA número (metricas.md §Garantias):
 *  - `firme`    → clique do redirector (tempo real, todo tap).
 *  - `defasada` → comissão Shopee (conversão/dinheiro, validação ~D+1).
 *  - `piso`     → recibo de leitura (parcial, cota inferior — nunca taxa/%).
 */
export type SourceReliability = "firme" | "defasada" | "piso";

/**
 * Janela explícita do relatório. A comissão Shopee fecha em janela ≤90 dias;
 * toda agregação carrega o intervalo `[desde, ate)` que produziu o número
 * (metricas.md §Atribuição "Janela explícita do relatório").
 */
export interface Window {
  readonly since: Date;
  readonly until: Date;
}

/**
 * Envelope de um número rotulado: o `valor`, a `fonte_confiabilidade` que diz
 * o quanto se pode confiar nele, e a `janela` que o produziu. Nunca se mistura
 * clique firme com comissão defasada com recibo-piso num mesmo número sem
 * rótulo (metricas.md §Garantias / 03-api §7).
 */
export interface Labeled<T = number> {
  readonly value: T;
  readonly source_reliability: SourceReliability;
  readonly window: Window;
}

// ────────────────────────────────────────────────────────────────────────────
// Visão geral
// ────────────────────────────────────────────────────────────────────────────

/**
 * KPIs de topo (03-api §7 GET /metricas/visao-geral). Cada KPI rotulado pela
 * sua fonte; `nao_atribuido` = cliques órfãos (sem envio correspondente),
 * contabilizados à parte, NUNCA descartados calado (metricas.md §Atribuição).
 */
export interface Overview {
  readonly window: Window;
  /** Cliques de produto (tempo real). FIRME. */
  readonly clicks: Labeled;
  /** Comissão ao-vivo (conversionReport projetado). DEFASADA. */
  readonly estimated_commission: Labeled;
  /** Comissão validada (validatedReport confirmado/pagável). DEFASADA. */
  readonly confirmed_commission: Labeled;
  /** Entregas (terminal `entregue` do producer, por batch×grupo). */
  readonly deliveries: Labeled;
  /** Leitores distintos por LID pseudônimo. PISO. */
  readonly distinct_readers: Labeled;
  /** Cliques órfãos (batch×grupo sem envio). Contabilizado, nunca descartado. */
  readonly unattributed: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Por campanha / por grupo
// ────────────────────────────────────────────────────────────────────────────

/** Linha por campanha (03-api §7 GET /metricas/por-campanha). */
export interface CampaignRow {
  readonly campaign_id: string;
  readonly clicks: number;
  /** # de conversões (linhas de comissão não-canceladas). */
  readonly conversions: number;
  readonly estimated_commission: number;
  readonly confirmed_commission: number;
  readonly deliveries: number;
}

/** Linha por grupo de uma campanha (03-api §7 GET /metricas/por-grupo). */
export interface GroupRow {
  readonly group_id: string;
  readonly clicks: number;
  readonly conversions: number;
  readonly estimated_commission: number;
  readonly confirmed_commission: number;
  readonly deliveries: number;
  /**
   * Sinal de GRUPO MORTO: entregou mas o clique não acompanha. A detecção é do
   * clique (tempo real), antes de qualquer venda (metricas.md §O que entrega).
   */
  readonly dead_group: boolean;
}

/**
 * Relatório por-campanha: o agregado é FIRME no clique e DEFASADO na comissão,
 * então o envelope carrega AMBOS os rótulos — quem exibe sabe que cliques são
 * tempo-real e comissão é projeção.
 */
export interface ReportByCampaign {
  readonly window: Window;
  readonly rows: readonly CampaignRow[];
  readonly clicks_source: SourceReliability; // firme
  readonly commission_source: SourceReliability; // defasada
  readonly unattributed: number;
}

export interface ReportByGroup {
  readonly window: Window;
  readonly campaign_id: string;
  readonly rows: readonly GroupRow[];
  readonly clicks_source: SourceReliability; // firme
  readonly commission_source: SourceReliability; // defasada
  readonly unattributed: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Funil
// ────────────────────────────────────────────────────────────────────────────

/**
 * Funil envio → clique (firme) → conversão (defasada) (03-api §7 GET
 * /metricas/funil). Conta SEM chaves Shopee tem funil que PARA no clique
 * (`sem_afiliado=true`): o zero na comissão é AUSÊNCIA de afiliado, não venda
 * perdida — a flag deixa a fronteira explícita (metricas.md §O que entrega).
 */
export interface Funnel {
  readonly window: Window;
  readonly campaign_id: string;
  readonly send: number; // entregas (producer)
  readonly click: number; // FIRME
  readonly conversion: number; // DEFASADA — # de conversões
  readonly estimated_commission: number; // DEFASADA
  readonly confirmed_commission: number; // DEFASADA
  /** Conta sem chaves → funil para no clique (sem afiliado = sem comissão). */
  readonly no_affiliate: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Leitores (recibo de leitura = PISO)
// ────────────────────────────────────────────────────────────────────────────

/** Ranking de membro mais engajado por LID pseudônimo (PISO). */
export interface ReaderRow {
  readonly lid: string;
  /** # de recibos do LID na janela (proxy de engajamento). */
  readonly engagement: number;
}

/**
 * Leitores (03-api §7 GET /metricas/leitores). PISO sempre: `leitores_distintos`
 * é "≥N leram", NUNCA taxa/%/censo. `membros − leitores` não dá os não-leitores
 * (metricas.md §O que NÃO promete).
 */
export interface ReadersReport {
  readonly window: Window;
  readonly campaign_id?: string;
  /** "≥N leram" — cota inferior, nunca taxa. PISO. */
  readonly distinct_readers: Labeled;
  readonly ranking: readonly ReaderRow[];
  /** Recibos com cobertura baixa (socket instável) — sinal de saúde do piso. */
  readonly low_coverage: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Captação (clique de convite = roteador)
// ────────────────────────────────────────────────────────────────────────────

/** Linha por link/origem de convite (03-api §7 GET /metricas/captacao). */
export interface CaptureRow {
  readonly invite_link_id: string;
  readonly source_label: string | null;
  readonly clicks: number;
  /** Cliques roteados a um grupo (novo membro entrando). */
  readonly routed: number;
  /** "clique sem grupo elegível" — sinal de capacidade esgotada (página de espera). */
  readonly no_eligible_group: number;
}

/**
 * Captação (03-api §7 GET /metricas/captacao). Clique de convite é FIRME (do
 * redirector de convite, tempo real) e DISTINTO do clique de produto. Expõe
 * "clique sem grupo elegível" como sinal de capacidade esgotada (metricas.md
 * §O que entrega / §Conversa com roteador-de-convite).
 */
export interface CaptureReport {
  readonly window: Window;
  readonly rows: readonly CaptureRow[];
  readonly source_reliability: SourceReliability; // firme
  readonly clicks_no_eligible_group_total: number;
}
