// @divulga/domain — módulo MÉTRICAS: consultas (read-only / agregações).
//
// LÊ os sinais públicos e monta os números, cada um ROTULADO pela confiabilidade
// da fonte + janela explícita + `nao_atribuido`. NÃO escreve nada, NÃO decide
// nada do fluxo (metricas.md §Garantias "Só lê contratos públicos").
//
// Fontes e rótulos (metricas.md §O que é):
//   - clique_evento (tipo=produto)        → FIRME    (tempo real)
//   - comissao (estado≠cancelada)         → DEFASADA (validação ~D+1)
//   - recibo_leitura (LID distinto)       → PISO     (parcial, nunca taxa)
//   - pedido (estado=entregue) = entregas → base do funil, vem do PRODUCER
//   - convite_clique_evento               → captação (FIRME, distinto do produto)
//
// Atribuição (metricas.md §Atribuição):
//   - clique casa por (batch_id, grupo_id); órfão (sem envio) = "não atribuído".
//   - recibo casa por messageId→envio (aqui: messageId do despacho).

import type { PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withConta } from "@divulga/db";

import type {
  Funil,
  Janela,
  LinhaCampanha,
  LinhaCaptacao,
  LinhaGrupo,
  LinhaLeitor,
  RelatorioCaptacao,
  RelatorioLeitores,
  RelatorioPorCampanha,
  RelatorioPorGrupo,
  RelatorioSerie,
  SerieDia,
  VisaoGeral,
} from "./tipos.js";

// ────────────────────────────────────────────────────────────────────────────
// helpers
// ────────────────────────────────────────────────────────────────────────────

interface Args {
  readonly desde: Date;
  readonly ate: Date;
  readonly client?: PrismaClient;
}

function janela(desde: Date, ate: Date): Janela {
  return { desde, ate };
}

/** Chave de dia UTC "YYYY-MM-DD" de um instante (bucket da série temporal). */
function diaUTC(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Lista contínua de dias "YYYY-MM-DD" (UTC) que cobrem [desde, ate) — um por dia
 * civil tocado pelo intervalo, sem buracos. É o eixo X da série: garante que dia
 * sem evento ainda apareça (com 0), em vez de sumir.
 */
function diasDoIntervalo(desde: Date, ate: Date): string[] {
  const dias: string[] = [];
  // Começa no início do dia UTC de `desde`; anda de 24h até cobrir `ate`.
  const cursor = new Date(
    Date.UTC(desde.getUTCFullYear(), desde.getUTCMonth(), desde.getUTCDate()),
  );
  // `ate` é exclusivo; o último dia é o que contém o instante imediatamente antes.
  const fim = ate.getTime();
  while (cursor.getTime() < fim) {
    dias.push(diaUTC(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dias;
}

/**
 * Cliques de produto atribuídos vs. órfãos. Um clique casa por `(batch_id,
 * grupo_id)`; é ATRIBUÍDO se existe ao menos 1 pedido (envio) com aquele
 * `(batch_id, grupo_id)`. Sem envio correspondente = ÓRFÃO → "não atribuído"
 * (metricas.md §Atribuição "Órfão ... contabilizado, nunca descartado calado").
 */
async function contarCliques(
  contaId: string,
  args: Args,
  filtro?: { batchId?: string; grupoId?: string },
): Promise<{ atribuidos: number; naoAtribuidos: number; porChave: Map<string, number> }> {
  const client = args.client ?? prismaSingleton;
  return withConta(
    contaId,
    async (tx) => {
      const cliques = await tx.cliqueEvento.findMany({
        where: {
          contaId,
          tipo: "produto",
          ts: { gte: args.desde, lt: args.ate },
          ...(filtro?.batchId ? { batchId: filtro.batchId } : {}),
          ...(filtro?.grupoId ? { grupoId: filtro.grupoId } : {}),
        },
        select: { batchId: true, grupoId: true },
      });

      // Conjunto de pares (batch,grupo) que TÊM envio — o pedido é o registro do
      // producer que carrega batch_id×grupo (a base "entregas" do funil também).
      const pedidos = await tx.pedido.findMany({
        where: {
          contaId,
          ...(filtro?.batchId ? { batchId: filtro.batchId } : {}),
          ...(filtro?.grupoId ? { grupoId: filtro.grupoId } : {}),
        },
        select: { batchId: true, grupoId: true },
        distinct: ["batchId", "grupoId"],
      });
      const comEnvio = new Set(pedidos.map((p) => `${p.batchId}::${p.grupoId}`));

      let atribuidos = 0;
      let naoAtribuidos = 0;
      const porChave = new Map<string, number>();
      for (const c of cliques) {
        const chave = `${c.batchId}::${c.grupoId}`;
        if (comEnvio.has(chave)) {
          atribuidos++;
          porChave.set(chave, (porChave.get(chave) ?? 0) + 1);
        } else {
          naoAtribuidos++;
        }
      }
      return { atribuidos, naoAtribuidos, porChave };
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 1) VISÃO GERAL
// ────────────────────────────────────────────────────────────────────────────

/**
 * KPIs de topo. Cada KPI rotulado pela sua fonte:
 *  - cliques            → FIRME
 *  - comissão estim/conf→ DEFASADA
 *  - leitores distintos → PISO
 * `nao_atribuido` = cliques órfãos (sem envio), contabilizado à parte.
 */
export async function visaoGeral(contaId: string, args: Args): Promise<VisaoGeral> {
  const client = args.client ?? prismaSingleton;
  const j = janela(args.desde, args.ate);

  const cli = await contarCliques(contaId, args);

  return withConta(
    contaId,
    async (tx) => {
      // Comissão DEFASADA: estimada = soma ao-vivo de não-canceladas; confirmada
      // = soma validada. cancelada NÃO soma (estorno).
      const comAgg = await tx.comissao.aggregate({
        where: { contaId, estado: { not: "cancelada" }, janelaEm: { gte: args.desde, lte: args.ate } },
        _sum: { receitaAoVivo: true, receitaValidada: true },
      });

      // Entregas = pedidos terminados em `entregue` (producer conhece batch×grupo).
      const entregas = await tx.pedido.count({
        where: { contaId, estado: "entregue", depositadoEm: { gte: args.desde, lt: args.ate } },
      });

      // Leitores distintos PISO: LIDs distintos (cota inferior, nunca taxa).
      const lids = await tx.reciboLeitura.findMany({
        where: { contaId, criadoEm: { gte: args.desde, lt: args.ate } },
        select: { userLid: true },
        distinct: ["userLid"],
      });

      return {
        janela: j,
        cliques: { valor: cli.atribuidos, fonte_confiabilidade: "firme", janela: j },
        comissao_estimada: {
          valor: Number(comAgg._sum.receitaAoVivo ?? 0),
          fonte_confiabilidade: "defasada",
          janela: j,
        },
        comissao_confirmada: {
          valor: Number(comAgg._sum.receitaValidada ?? 0),
          fonte_confiabilidade: "defasada",
          janela: j,
        },
        entregas: { valor: entregas, fonte_confiabilidade: "firme", janela: j },
        leitores_distintos: { valor: lids.length, fonte_confiabilidade: "piso", janela: j },
        nao_atribuido: cli.naoAtribuidos,
      } satisfies VisaoGeral;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 1b) SÉRIE (tendência por dia) — alimenta os gráficos de linha
// ────────────────────────────────────────────────────────────────────────────

/**
 * Série diária no intervalo [desde, ate): uma linha por DIA, sem buracos (dia
 * sem evento vem com 0). Cliques são FIRMES — agrupa o `clique_evento`
 * (tipo=produto) por dia UTC. Pedidos/vendas/comissão ficam 0 por ora: vêm da
 * Shopee e o pull ainda não existe (ver TODO abaixo). Sem mock — 0 é a ausência
 * honesta do dado (metricas.md §O que NÃO promete).
 *
 * Diferente do `visaoGeral`, a série conta TODOS os cliques de produto do dia
 * (não filtra órfãos): a tendência de tráfego é o sinal, e o "não atribuído"
 * fica para os relatórios que cruzam com envio.
 */
export async function serie(contaId: string, args: Args): Promise<RelatorioSerie> {
  const client = args.client ?? prismaSingleton;
  const j = janela(args.desde, args.ate);

  return withConta(
    contaId,
    async (tx) => {
      // Cliques de produto na janela; bucketiza por dia UTC em JS (mesmo estilo
      // de agregação-em-memória do `contarCliques`).
      const cliques = await tx.cliqueEvento.findMany({
        where: {
          contaId,
          tipo: "produto",
          ts: { gte: args.desde, lt: args.ate },
        },
        select: { ts: true },
      });

      const cliquesPorDia = new Map<string, number>();
      for (const c of cliques) {
        const dia = diaUTC(c.ts);
        cliquesPorDia.set(dia, (cliquesPorDia.get(dia) ?? 0) + 1);
      }

      // TODO(pull-shopee): pedidos/vendas/comissaoEstimada/comissaoValidada saem
      // do rollup diário `(campanha, grupo, dia)` da Shopee (pedidos = COUNT,
      // vendas = SUM actualAmount, comissaoEstimada = SUM conversionReport.
      // totalCommission, comissaoValidada = SUM validatedReport.totalCommission).
      // Enquanto o pull não existe e a conta não tem chaves ativas, ficam 0 — não
      // inventar (metricas.md §De onde vem cada dado / §Conversa com Integração
      // Shopee: "Conta sem chaves não produz comissão").
      const dias: SerieDia[] = diasDoIntervalo(args.desde, args.ate).map((dia) => ({
        dia,
        cliques: cliquesPorDia.get(dia) ?? 0,
        pedidos: 0,
        vendas: 0,
        comissaoEstimada: 0,
        comissaoValidada: 0,
      }));

      return { janela: j, dias } satisfies RelatorioSerie;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 2) POR CAMPANHA
// ────────────────────────────────────────────────────────────────────────────

export async function porCampanha(contaId: string, args: Args): Promise<RelatorioPorCampanha> {
  const client = args.client ?? prismaSingleton;
  const j = janela(args.desde, args.ate);
  const cli = await contarCliques(contaId, args);

  return withConta(
    contaId,
    async (tx) => {
      // cliques por campanha (batch_id) — só os ATRIBUÍDOS (têm envio).
      const cliquesPorCampanha = new Map<string, number>();
      for (const [chave, n] of cli.porChave) {
        const batch = chave.split("::")[0]!;
        cliquesPorCampanha.set(batch, (cliquesPorCampanha.get(batch) ?? 0) + n);
      }

      // entregas por campanha (batch_id) = pedidos entregues.
      const entregasRows = await tx.pedido.groupBy({
        by: ["batchId"],
        where: { contaId, estado: "entregue", depositadoEm: { gte: args.desde, lt: args.ate } },
        _count: { _all: true },
      });
      const entregasPorCampanha = new Map(entregasRows.map((r) => [r.batchId, r._count._all]));

      // comissão por campanha (estado≠cancelada).
      const comissoes = await tx.comissao.findMany({
        where: { contaId, estado: { not: "cancelada" }, janelaEm: { gte: args.desde, lte: args.ate } },
        select: { campanhaId: true, receitaAoVivo: true, receitaValidada: true },
      });
      const comPorCampanha = new Map<
        string,
        { estimada: number; confirmada: number; conversoes: number }
      >();
      for (const c of comissoes) {
        const cur = comPorCampanha.get(c.campanhaId) ?? { estimada: 0, confirmada: 0, conversoes: 0 };
        cur.estimada += Number(c.receitaAoVivo);
        cur.confirmada += Number(c.receitaValidada ?? 0);
        cur.conversoes += 1;
        comPorCampanha.set(c.campanhaId, cur);
      }

      const campanhas = new Set<string>([
        ...cliquesPorCampanha.keys(),
        ...entregasPorCampanha.keys(),
        ...comPorCampanha.keys(),
      ]);

      const linhas: LinhaCampanha[] = [...campanhas].map((campanha_id) => {
        const com = comPorCampanha.get(campanha_id);
        return {
          campanha_id,
          cliques: cliquesPorCampanha.get(campanha_id) ?? 0,
          conversoes: com?.conversoes ?? 0,
          comissao_estimada: com?.estimada ?? 0,
          comissao_confirmada: com?.confirmada ?? 0,
          entregas: entregasPorCampanha.get(campanha_id) ?? 0,
        };
      });
      linhas.sort((a, b) => b.cliques - a.cliques);

      return {
        janela: j,
        linhas,
        fonte_cliques: "firme",
        fonte_comissao: "defasada",
        nao_atribuido: cli.naoAtribuidos,
      } satisfies RelatorioPorCampanha;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 3) POR GRUPO (de uma campanha) — detecção de grupo morto pelo clique
// ────────────────────────────────────────────────────────────────────────────

export async function porGrupo(
  contaId: string,
  campanhaId: string,
  args: Args,
): Promise<RelatorioPorGrupo> {
  const client = args.client ?? prismaSingleton;
  const j = janela(args.desde, args.ate);
  const cli = await contarCliques(contaId, args, { batchId: campanhaId });

  return withConta(
    contaId,
    async (tx) => {
      const cliquesPorGrupo = new Map<string, number>();
      for (const [chave, n] of cli.porChave) {
        const grupo = chave.split("::")[1]!;
        cliquesPorGrupo.set(grupo, (cliquesPorGrupo.get(grupo) ?? 0) + n);
      }

      const entregasRows = await tx.pedido.groupBy({
        by: ["grupoId"],
        where: {
          contaId,
          batchId: campanhaId,
          estado: "entregue",
          depositadoEm: { gte: args.desde, lt: args.ate },
        },
        _count: { _all: true },
      });
      const entregasPorGrupo = new Map(entregasRows.map((r) => [r.grupoId, r._count._all]));

      const comissoes = await tx.comissao.findMany({
        where: {
          contaId,
          campanhaId,
          estado: { not: "cancelada" },
          janelaEm: { gte: args.desde, lte: args.ate },
        },
        select: { grupoId: true, receitaAoVivo: true, receitaValidada: true },
      });
      const comPorGrupo = new Map<
        string,
        { estimada: number; confirmada: number; conversoes: number }
      >();
      for (const c of comissoes) {
        const cur = comPorGrupo.get(c.grupoId) ?? { estimada: 0, confirmada: 0, conversoes: 0 };
        cur.estimada += Number(c.receitaAoVivo);
        cur.confirmada += Number(c.receitaValidada ?? 0);
        cur.conversoes += 1;
        comPorGrupo.set(c.grupoId, cur);
      }

      const grupos = new Set<string>([
        ...cliquesPorGrupo.keys(),
        ...entregasPorGrupo.keys(),
        ...comPorGrupo.keys(),
      ]);

      const linhas: LinhaGrupo[] = [...grupos].map((grupo_id) => {
        const com = comPorGrupo.get(grupo_id);
        const cliques = cliquesPorGrupo.get(grupo_id) ?? 0;
        const entregas = entregasPorGrupo.get(grupo_id) ?? 0;
        return {
          grupo_id,
          cliques,
          conversoes: com?.conversoes ?? 0,
          comissao_estimada: com?.estimada ?? 0,
          comissao_confirmada: com?.confirmada ?? 0,
          entregas,
          // GRUPO MORTO: entregou mas não houve clique (detecção pelo clique,
          // tempo real, antes de qualquer venda).
          grupo_morto: entregas > 0 && cliques === 0,
        };
      });
      linhas.sort((a, b) => b.cliques - a.cliques);

      return {
        janela: j,
        campanha_id: campanhaId,
        linhas,
        fonte_cliques: "firme",
        fonte_comissao: "defasada",
        nao_atribuido: cli.naoAtribuidos,
      } satisfies RelatorioPorGrupo;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 4) FUNIL (envio → clique → conversão)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Funil de uma campanha: envio (entregas, producer) → clique (FIRME) → conversão
 * (DEFASADA). `sem_afiliado` = conta sem chaves Shopee ativas → funil PARA no
 * clique (o zero na comissão é ausência de afiliado, não venda perdida).
 */
export async function funil(
  contaId: string,
  campanhaId: string,
  args: Args,
): Promise<Funil> {
  const client = args.client ?? prismaSingleton;
  const j = janela(args.desde, args.ate);
  const cli = await contarCliques(contaId, args, { batchId: campanhaId });

  return withConta(
    contaId,
    async (tx) => {
      const envio = await tx.pedido.count({
        where: {
          contaId,
          batchId: campanhaId,
          estado: "entregue",
          depositadoEm: { gte: args.desde, lt: args.ate },
        },
      });

      const comAgg = await tx.comissao.aggregate({
        where: {
          contaId,
          campanhaId,
          estado: { not: "cancelada" },
          janelaEm: { gte: args.desde, lte: args.ate },
        },
        _sum: { receitaAoVivo: true, receitaValidada: true },
        _count: { _all: true },
      });

      // Conta SEM chaves ativas → sem afiliado → funil para no clique. Chaves
      // "ativa" = único estado que gera afiliado/comissão.
      const chaveAtiva = await tx.chaveShopeeConta.count({
        where: { contaId, estado: "ativa" },
      });

      return {
        janela: j,
        campanha_id: campanhaId,
        envio,
        clique: cli.atribuidos,
        conversao: comAgg._count._all,
        comissao_estimada: Number(comAgg._sum.receitaAoVivo ?? 0),
        comissao_confirmada: Number(comAgg._sum.receitaValidada ?? 0),
        sem_afiliado: chaveAtiva === 0,
      } satisfies Funil;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 5) LEITORES (recibo de leitura = PISO)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Leitores distintos + ranking de engajados por LID pseudônimo. PISO sempre:
 * "≥N leram", NUNCA taxa/%/censo. Quando `campanhaId` é dado, casa o recibo por
 * messageId→envio (despacho daquela campanha).
 */
export async function leitores(
  contaId: string,
  args: Args & { campanhaId?: string },
): Promise<RelatorioLeitores> {
  const client = args.client ?? prismaSingleton;
  const j = janela(args.desde, args.ate);

  return withConta(
    contaId,
    async (tx) => {
      // Filtro por campanha: recibo casa por messageId→envio (NUNCA LID→envio).
      // O despacho é o mapa id_pedido↔messageId↔batch_id; pega os messageIds da
      // campanha e filtra os recibos por eles.
      let messageIds: string[] | undefined;
      if (args.campanhaId) {
        const desps = await tx.despacho.findMany({
          where: { contaId, batchId: args.campanhaId },
          select: { messageId: true },
        });
        messageIds = desps.map((d) => d.messageId);
        if (messageIds.length === 0) {
          return {
            janela: j,
            campanha_id: args.campanhaId,
            leitores_distintos: { valor: 0, fonte_confiabilidade: "piso", janela: j },
            ranking: [],
            cobertura_baixa: 0,
          } satisfies RelatorioLeitores;
        }
      }

      const recibos = await tx.reciboLeitura.findMany({
        where: {
          contaId,
          criadoEm: { gte: args.desde, lt: args.ate },
          ...(messageIds ? { messageId: { in: messageIds } } : {}),
        },
        select: { userLid: true, cobertura: true },
      });

      const porLid = new Map<string, number>();
      let coberturaBaixa = 0;
      for (const r of recibos) {
        porLid.set(r.userLid, (porLid.get(r.userLid) ?? 0) + 1);
        if (r.cobertura === "baixa") coberturaBaixa++;
      }

      const ranking: LinhaLeitor[] = [...porLid.entries()]
        .map(([lid, engajamento]) => ({ lid, engajamento }))
        .sort((a, b) => b.engajamento - a.engajamento);

      return {
        janela: j,
        campanha_id: args.campanhaId,
        leitores_distintos: { valor: porLid.size, fonte_confiabilidade: "piso", janela: j },
        ranking,
        cobertura_baixa: coberturaBaixa,
      } satisfies RelatorioLeitores;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 6) CAPTAÇÃO (clique de convite = roteador, distinto do clique de produto)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Cliques de convite por link/origem (novos membros entrando), distintos do
 * clique de produto. Expõe "clique sem grupo elegível" como sinal de capacidade
 * esgotada. FIRME (do redirector de convite, tempo real).
 */
export async function captacao(contaId: string, args: Args): Promise<RelatorioCaptacao> {
  const client = args.client ?? prismaSingleton;
  const j = janela(args.desde, args.ate);

  return withConta(
    contaId,
    async (tx) => {
      const cliques = await tx.conviteCliqueEvento.findMany({
        where: { contaId, ts: { gte: args.desde, lt: args.ate } },
        select: {
          conviteLinkId: true,
          origemLabel: true,
          roteadoParaGrupoId: true,
          semGrupoElegivel: true,
        },
      });

      const porLink = new Map<
        string,
        { origem_label: string | null; cliques: number; roteados: number; sem: number }
      >();
      let semTotal = 0;
      for (const c of cliques) {
        const cur =
          porLink.get(c.conviteLinkId) ??
          { origem_label: c.origemLabel, cliques: 0, roteados: 0, sem: 0 };
        cur.cliques += 1;
        if (c.roteadoParaGrupoId) cur.roteados += 1;
        if (c.semGrupoElegivel) {
          cur.sem += 1;
          semTotal += 1;
        }
        porLink.set(c.conviteLinkId, cur);
      }

      const linhas: LinhaCaptacao[] = [...porLink.entries()]
        .map(([convite_link_id, v]) => ({
          convite_link_id,
          origem_label: v.origem_label,
          cliques: v.cliques,
          roteados: v.roteados,
          sem_grupo_elegivel: v.sem,
        }))
        .sort((a, b) => b.cliques - a.cliques);

      return {
        janela: j,
        linhas,
        fonte_confiabilidade: "firme",
        cliques_sem_grupo_elegivel_total: semTotal,
      } satisfies RelatorioCaptacao;
    },
    client,
  );
}
