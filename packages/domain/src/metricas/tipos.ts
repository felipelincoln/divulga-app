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
export type FonteConfiabilidade = "firme" | "defasada" | "piso";

/**
 * Janela explícita do relatório. A comissão Shopee fecha em janela ≤90 dias;
 * toda agregação carrega o intervalo `[desde, ate)` que produziu o número
 * (metricas.md §Atribuição "Janela explícita do relatório").
 */
export interface Janela {
  readonly desde: Date;
  readonly ate: Date;
}

/**
 * Envelope de um número rotulado: o `valor`, a `fonte_confiabilidade` que diz
 * o quanto se pode confiar nele, e a `janela` que o produziu. Nunca se mistura
 * clique firme com comissão defasada com recibo-piso num mesmo número sem
 * rótulo (metricas.md §Garantias / 03-api §7).
 */
export interface Rotulado<T = number> {
  readonly valor: T;
  readonly fonte_confiabilidade: FonteConfiabilidade;
  readonly janela: Janela;
}

// ────────────────────────────────────────────────────────────────────────────
// Visão geral
// ────────────────────────────────────────────────────────────────────────────

/**
 * KPIs de topo (03-api §7 GET /metricas/visao-geral). Cada KPI rotulado pela
 * sua fonte; `nao_atribuido` = cliques órfãos (sem envio correspondente),
 * contabilizados à parte, NUNCA descartados calado (metricas.md §Atribuição).
 */
export interface VisaoGeral {
  readonly janela: Janela;
  /** Cliques de produto (tempo real). FIRME. */
  readonly cliques: Rotulado;
  /** Comissão ao-vivo (conversionReport projetado). DEFASADA. */
  readonly comissao_estimada: Rotulado;
  /** Comissão validada (validatedReport confirmado/pagável). DEFASADA. */
  readonly comissao_confirmada: Rotulado;
  /** Entregas (terminal `entregue` do producer, por batch×grupo). */
  readonly entregas: Rotulado;
  /** Leitores distintos por LID pseudônimo. PISO. */
  readonly leitores_distintos: Rotulado;
  /** Cliques órfãos (batch×grupo sem envio). Contabilizado, nunca descartado. */
  readonly nao_atribuido: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Por campanha / por grupo
// ────────────────────────────────────────────────────────────────────────────

/** Linha por campanha (03-api §7 GET /metricas/por-campanha). */
export interface LinhaCampanha {
  readonly campanha_id: string;
  readonly cliques: number;
  /** # de conversões (linhas de comissão não-canceladas). */
  readonly conversoes: number;
  readonly comissao_estimada: number;
  readonly comissao_confirmada: number;
  readonly entregas: number;
}

/** Linha por grupo de uma campanha (03-api §7 GET /metricas/por-grupo). */
export interface LinhaGrupo {
  readonly grupo_id: string;
  readonly cliques: number;
  readonly conversoes: number;
  readonly comissao_estimada: number;
  readonly comissao_confirmada: number;
  readonly entregas: number;
  /**
   * Sinal de GRUPO MORTO: entregou mas o clique não acompanha. A detecção é do
   * clique (tempo real), antes de qualquer venda (metricas.md §O que entrega).
   */
  readonly grupo_morto: boolean;
}

/**
 * Relatório por-campanha: o agregado é FIRME no clique e DEFASADO na comissão,
 * então o envelope carrega AMBOS os rótulos — quem exibe sabe que cliques são
 * tempo-real e comissão é projeção.
 */
export interface RelatorioPorCampanha {
  readonly janela: Janela;
  readonly linhas: readonly LinhaCampanha[];
  readonly fonte_cliques: FonteConfiabilidade; // firme
  readonly fonte_comissao: FonteConfiabilidade; // defasada
  readonly nao_atribuido: number;
}

export interface RelatorioPorGrupo {
  readonly janela: Janela;
  readonly campanha_id: string;
  readonly linhas: readonly LinhaGrupo[];
  readonly fonte_cliques: FonteConfiabilidade; // firme
  readonly fonte_comissao: FonteConfiabilidade; // defasada
  readonly nao_atribuido: number;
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
export interface Funil {
  readonly janela: Janela;
  readonly campanha_id: string;
  readonly envio: number; // entregas (producer)
  readonly clique: number; // FIRME
  readonly conversao: number; // DEFASADA — # de conversões
  readonly comissao_estimada: number; // DEFASADA
  readonly comissao_confirmada: number; // DEFASADA
  /** Conta sem chaves → funil para no clique (sem afiliado = sem comissão). */
  readonly sem_afiliado: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// Leitores (recibo de leitura = PISO)
// ────────────────────────────────────────────────────────────────────────────

/** Ranking de membro mais engajado por LID pseudônimo (PISO). */
export interface LinhaLeitor {
  readonly lid: string;
  /** # de recibos do LID na janela (proxy de engajamento). */
  readonly engajamento: number;
}

/**
 * Leitores (03-api §7 GET /metricas/leitores). PISO sempre: `leitores_distintos`
 * é "≥N leram", NUNCA taxa/%/censo. `membros − leitores` não dá os não-leitores
 * (metricas.md §O que NÃO promete).
 */
export interface RelatorioLeitores {
  readonly janela: Janela;
  readonly campanha_id?: string;
  /** "≥N leram" — cota inferior, nunca taxa. PISO. */
  readonly leitores_distintos: Rotulado;
  readonly ranking: readonly LinhaLeitor[];
  /** Recibos com cobertura baixa (socket instável) — sinal de saúde do piso. */
  readonly cobertura_baixa: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Série temporal (tendência por dia)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Um ponto da série: as métricas do funil somadas/contadas para UM dia (chave
 * `dia` = "YYYY-MM-DD", UTC). Cliques são FIRMES (do redirector, tempo real);
 * pedidos/vendas/comissão vêm da Shopee e ficam em 0 enquanto o pull não existe
 * (conta sem chaves não produz comissão — metricas.md §Conversa com / §O que
 * NÃO promete). Sem mock: 0 é a ausência honesta do dado.
 */
export interface SerieDia {
  /** Dia do ponto, "YYYY-MM-DD" (UTC). */
  readonly dia: string;
  /** Cliques de produto do dia. FIRME. */
  readonly cliques: number;
  /** # de pedidos atribuídos. DEFASADA (0 até o pull Shopee). */
  readonly pedidos: number;
  /** GMV (R$) do dia. DEFASADA (0 até o pull Shopee). */
  readonly vendas: number;
  /** Comissão estimada/ao-vivo. DEFASADA (0 até o pull Shopee). */
  readonly comissaoEstimada: number;
  /** Comissão validada/confirmada. DEFASADA (0 até o pull Shopee). */
  readonly comissaoValidada: number;
}

/**
 * Série temporal para os gráficos de tendência (03-api §7). Uma linha por DIA
 * no intervalo [desde, ate), SEM buracos — dias sem evento vêm com 0 para a
 * série ser contínua. Cliques são FIRMES; o resto é DEFASADO e fica 0 enquanto
 * o pull de comissão da Shopee não existe.
 */
export interface RelatorioSerie {
  readonly janela: Janela;
  readonly dias: readonly SerieDia[];
}

// ────────────────────────────────────────────────────────────────────────────
// Captação (clique de convite = roteador)
// ────────────────────────────────────────────────────────────────────────────

/** Linha por link/origem de convite (03-api §7 GET /metricas/captacao). */
export interface LinhaCaptacao {
  readonly convite_link_id: string;
  readonly origem_label: string | null;
  readonly cliques: number;
  /** Cliques roteados a um grupo (novo membro entrando). */
  readonly roteados: number;
  /** "clique sem grupo elegível" — sinal de capacidade esgotada (página de espera). */
  readonly sem_grupo_elegivel: number;
}

/**
 * Captação (03-api §7 GET /metricas/captacao). Clique de convite é FIRME (do
 * redirector de convite, tempo real) e DISTINTO do clique de produto. Expõe
 * "clique sem grupo elegível" como sinal de capacidade esgotada (metricas.md
 * §O que entrega / §Conversa com roteador-de-convite).
 */
export interface RelatorioCaptacao {
  readonly janela: Janela;
  readonly linhas: readonly LinhaCaptacao[];
  readonly fonte_confiabilidade: FonteConfiabilidade; // firme
  readonly cliques_sem_grupo_elegivel_total: number;
}
