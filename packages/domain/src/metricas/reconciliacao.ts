// @divulga/domain — módulo MÉTRICAS: reconciliação de comissão.
//
// Ingere o relatório Shopee (lista de conversions com `conversionId`) e faz
// UPSERT idempotente por `conversionId` na tabela `comissao`. A reconciliação é
// a ponte entre @divulga/shopee (que produz `[{conversionId, utmContent,
// receitaAoVivo, receitaValidada}]`) e a métrica DEFASADA.
//
// Fonte de comportamento:
//   /Users/felipe/Repos/divulga/integracao-shopee.md §Comissão
//   /Users/felipe/Repos/divulga/metricas.md §Atribuição
//   planejamento/01-data-model.md §12 (comissao, comissao_fora_plataforma)
//
// Invariantes (do doc):
//  - IDEMPOTENTE por `conversionId`: o valor ao-vivo é SUBSTITUÍDO (não somado)
//    quando valida (estimada→confirmada). Sem dupla contagem, sem número que
//    "anda" sem aviso (metricas.md §Atribuição).
//  - Atribuição por `(campanhaId, grupoId)` via parse posicional do utmContent
//    (subId1=campanha, subId2=grupo). IMUTÁVEL após a 1ª atribuição: mudança de
//    subId reportada entre puxadas é IGNORADA (anomalia logada), não re-atribui
//    (integracao-shopee §Comissão "par imutável após 1ª atribuição").
//  - DESAPARECIMENTO/ESTORNO: um conversionId que sumiu da janela re-puxada é
//    marcado `cancelada` (não soma) — nunca receita fantasma.
//  - NÃO-ATRIBUÍDO: conversion cujo utmContent não parseia / subId2 sem grupo
//    conhecido vai pro balde "fora da plataforma / não atribuído", nunca
//    descartado em silêncio (integracao-shopee §Comissão "balde fora").

import type { Prisma, PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withConta } from "@divulga/db";
import { lerSubidMapa } from "@divulga/shopee";

// ────────────────────────────────────────────────────────────────────────────
// Entrada: a forma de uma conversion no relatório Shopee
// ────────────────────────────────────────────────────────────────────────────

/**
 * Uma conversion do relatório Shopee (conversionReport / validatedReport).
 * `utmContent` traz os subIds concatenados por hífen (subId1-subId2-…); o parse
 * posicional recupera `(campanha, grupo)`.
 *
 * `receitaValidada` presente ⇒ a Shopee VALIDOU (vira `confirmada`); ausente ⇒
 * ainda é projeção ao-vivo.
 */
export interface ConversionShopee {
  readonly conversionId: string;
  /** subIds concatenados por hífen — `v1-v2-…`. // VALIDAR-E2E o formato exato. */
  readonly utmContent: string;
  readonly receitaAoVivo: number;
  readonly receitaValidada?: number | null;
}

/** Relatório completo de uma puxada, com a janela que o produziu. */
export interface RelatorioComissao {
  readonly desde: Date;
  readonly ate: Date;
  readonly conversions: readonly ConversionShopee[];
}

export interface ReconciliacaoResultado {
  /** conversions criadas/atualizadas e atribuídas a um grupo conhecido. */
  readonly atribuidas: number;
  /** conversions cujo utmContent não parseou / subId2 sem grupo → balde "fora". */
  readonly nao_atribuidas: number;
  /** conversions que SUMIRAM da janela re-puxada → marcadas `cancelada`. */
  readonly canceladas: number;
  /** anomalias: subId reportado mudou entre puxadas (atribuição IMUTÁVEL). */
  readonly anomalias_atribuicao: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Parse posicional do utmContent → (campanha, grupo)
// ────────────────────────────────────────────────────────────────────────────

export interface SubIdsParsed {
  /** subId1 = campanha. */
  readonly campanha: string;
  /** subId2 = grupo. */
  readonly grupo: string;
}

/**
 * Parse POSICIONAL do utmContent: `subId1-subId2-…` → `{campanha, grupo}`.
 * `split('-')` posicional — subId1 na posição 0, subId2 na posição 1. Cada valor
 * é alfanumérico sem hífen (o hífen é o separador), então o split é seguro.
 * Retorna `null` se não há ao menos 2 posições não-vazias (vai pro balde "fora").
 *
 * // VALIDAR-E2E: confirmar o separador/parse posicional contra o relatório real
 * // (integracao-shopee §Gaps abertos "Formato do utmContent com 2 subIds").
 */
export function parseUtmContent(utmContent: string): SubIdsParsed | null {
  if (typeof utmContent !== "string") return null;
  const partes = utmContent.split("-");
  const campanha = partes[0]?.trim();
  const grupo = partes[1]?.trim();
  if (!campanha || !grupo) return null;
  return { campanha, grupo };
}

// ────────────────────────────────────────────────────────────────────────────
// Reconciliação — upsert idempotente por conversionId
// ────────────────────────────────────────────────────────────────────────────

/**
 * Reconcilia um relatório Shopee na tabela `comissao` (idempotente por
 * conversionId). Para cada conversion:
 *
 *  1. parse posicional do utmContent → `(subId1=campanha, subId2=grupo)`;
 *  2. resolve `subId2 → grupo_id` via `subid_mapa` (@divulga/shopee). O mapa é
 *     append-only: relatórios atrasados (até 90d) sempre resolvem ao grupo
 *     original;
 *  3. UPSERT por conversionId:
 *     - NOVO → insere com a atribuição `(campanha_id, grupo_id)` (imutável);
 *     - EXISTENTE → atualiza SÓ os valores (receita ao-vivo SUBSTITUÍDA, não
 *       somada; receita validada quando presente) e o estado (ao_vivo→validada).
 *       A atribuição `(campanha_id, grupo_id)` NUNCA muda; subId reportado
 *       diferente do gravado é ANOMALIA (conta, não re-atribui).
 *
 * Conversions cujo utmContent não parseia OU cujo subId2 não está no `subid_mapa`
 * vão pro balde "não-atribuído" (contabilizado no resultado, nunca descartado).
 *
 * DESAPARECIMENTO: conversionIds que existiam na janela `[desde, ate)` mas NÃO
 * vieram nesta puxada são marcados `cancelada` (estorno Shopee). `cancelada` não
 * soma em nenhuma agregação.
 *
 * `campanhaIdResolver` mapeia o subId1 (namespaced, ex. `wf`+hex) → o
 * `campanha_id` (uuid) interno. Default: identidade (subId1 já é o campanha_id).
 * O `grupo` (subId2) SEMPRE resolve via `subid_mapa` (mapa append-only por conta).
 */
export async function reconciliarComissao(
  contaId: string,
  rel: RelatorioComissao,
  opts: {
    /** subId1 → campanha_id interno. Default: identidade. */
    readonly campanhaIdResolver?: (subId1: string) => string;
    /** Hook de log de anomalia (subId mudou entre puxadas). */
    readonly onAnomalia?: (info: {
      conversionId: string;
      gravado: { campanhaId: string; grupoId: string };
      reportado: { campanha: string; grupo: string };
    }) => void;
    readonly client?: PrismaClient;
  } = {},
): Promise<ReconciliacaoResultado> {
  const client = opts.client ?? prismaSingleton;
  const resolveCampanha = opts.campanhaIdResolver ?? ((s: string) => s);

  let atribuidas = 0;
  let nao_atribuidas = 0;
  let anomalias = 0;

  const vistosNaPuxada = new Set<string>();

  for (const c of rel.conversions) {
    vistosNaPuxada.add(c.conversionId);

    const parsed = parseUtmContent(c.utmContent);
    if (!parsed) {
      // utmContent não parseou → "fora da plataforma / não atribuído".
      nao_atribuidas++;
      continue;
    }

    // subId2 (grupo) resolve via subid_mapa append-only (relatórios atrasados
    // até 90d resolvem ao grupo original).
    const grupoId = await lerSubidMapa(contaId, parsed.grupo, client);
    if (!grupoId) {
      // subId2 desconhecido (divulgação fora do app) → balde "não atribuído".
      nao_atribuidas++;
      continue;
    }
    const campanhaId = resolveCampanha(parsed.campanha);

    await withConta(
      contaId,
      async (tx) => {
        const existente = await tx.comissao.findUnique({
          where: { conversionId: c.conversionId },
          select: { campanhaId: true, grupoId: true },
        });

        if (existente) {
          // Atribuição IMUTÁVEL: subId reportado diferente do gravado é anomalia
          // (loga, NÃO re-atribui o grupo).
          if (existente.campanhaId !== campanhaId || existente.grupoId !== grupoId) {
            anomalias++;
            opts.onAnomalia?.({
              conversionId: c.conversionId,
              gravado: existente,
              reportado: { campanha: campanhaId, grupo: grupoId },
            });
          }
          // SUBSTITUI valores (não soma); estado avança ao_vivo→validada quando
          // a receita validada aparece. Re-puxar a MESMA conversion = no-op de
          // valor (idempotente).
          await tx.comissao.update({
            where: { conversionId: c.conversionId },
            data: {
              receitaAoVivo: c.receitaAoVivo,
              receitaValidada: c.receitaValidada ?? null,
              estado: c.receitaValidada != null ? "validada" : "ao_vivo",
              janelaEm: rel.ate,
              // campanhaId / grupoId NÃO entram aqui — atribuição imutável.
            },
          });
        } else {
          await tx.comissao.create({
            data: {
              conversionId: c.conversionId,
              contaId,
              campanhaId,
              grupoId,
              receitaAoVivo: c.receitaAoVivo,
              receitaValidada: c.receitaValidada ?? null,
              estado: c.receitaValidada != null ? "validada" : "ao_vivo",
              janelaEm: rel.ate,
            },
          });
        }
      },
      client,
    );
    atribuidas++;
  }

  // DESAPARECIMENTO/ESTORNO: conversions que existiam na janela mas sumiram desta
  // puxada → `cancelada` (não soma). Só toca linhas NÃO-canceladas (idempotente:
  // re-rodar não re-cancela nem ressuscita).
  const canceladas = await withConta(
    contaId,
    async (tx) => {
      const naJanela = await tx.comissao.findMany({
        where: {
          contaId,
          janelaEm: { gte: rel.desde, lte: rel.ate },
          estado: { not: "cancelada" },
        },
        select: { conversionId: true },
      });
      const sumiram = naJanela
        .map((x) => x.conversionId)
        .filter((id) => !vistosNaPuxada.has(id));
      if (sumiram.length === 0) return 0;
      const r = await tx.comissao.updateMany({
        where: { conversionId: { in: sumiram } },
        data: { estado: "cancelada" },
      });
      return r.count;
    },
    client,
  );

  return {
    atribuidas,
    nao_atribuidas,
    canceladas,
    anomalias_atribuicao: anomalias,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Comissão fora da plataforma (balde manual / reconciliação com o total)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Registra/atualiza o balde "fora da plataforma" de uma janela: o total do
 * `validatedReport` da conta vs. o que foi atribuído a campanhas nossas. Deixa
 * explícito "X de Y veio de campanhas nossas, o resto é divulgação sua fora do
 * app" — evita a percepção de "comissão escondida" (integracao-shopee §Comissão
 * "Conversões fora da plataforma").
 *
 * `atribuidoNossas` é calculado das comissões atribuídas (validadas) na janela;
 * `restoFora = totalValidatedReport − atribuidoNossas` (piso 0). Idempotente por
 * `(conta, janela)`: re-registrar a mesma janela SUBSTITUI (não soma).
 */
export async function registrarComissaoForaPlataforma(
  contaId: string,
  janela: { desde: Date; ate: Date },
  totalValidatedReport: number,
  client: PrismaClient = prismaSingleton,
): Promise<{ atribuido_nossas: number; resto_fora: number }> {
  return withConta(
    contaId,
    async (tx) => {
      const agg = await tx.comissao.aggregate({
        where: {
          contaId,
          estado: "validada",
          janelaEm: { gte: janela.desde, lte: janela.ate },
        },
        _sum: { receitaValidada: true },
      });
      const atribuido = Number(agg._sum.receitaValidada ?? 0);
      const restoFora = Math.max(0, totalValidatedReport - atribuido);

      // Idempotente por (conta, janela): localiza a linha da janela e substitui.
      const existente = await tx.comissaoForaPlataforma.findFirst({
        where: { contaId, janelaInicio: janela.desde, janelaFim: janela.ate },
        select: { id: true },
      });
      if (existente) {
        await tx.comissaoForaPlataforma.update({
          where: { id: existente.id },
          data: {
            totalValidatedReport,
            atribuidoNossas: atribuido,
            restoFora,
          },
        });
      } else {
        await tx.comissaoForaPlataforma.create({
          data: {
            contaId,
            janelaInicio: janela.desde,
            janelaFim: janela.ate,
            totalValidatedReport,
            atribuidoNossas: atribuido,
            restoFora,
          },
        });
      }
      return { atribuido_nossas: atribuido, resto_fora: restoFora };
    },
    client,
  );
}

/** Re-export do tipo Prisma p/ chamadores que passem `client`. */
export type { Prisma };
