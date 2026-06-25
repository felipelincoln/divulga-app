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
import { prisma as prismaSingleton, withAccount } from "@divulga/db";
import { readSubidMap } from "@divulga/shopee";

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
export interface ShopeeConversion {
  readonly conversionId: string;
  /** subIds concatenados por hífen — `v1-v2-…`. // VALIDAR-E2E o formato exato. */
  readonly utmContent: string;
  readonly liveRevenue: number;
  readonly validatedRevenue?: number | null;
}

/** Relatório completo de uma puxada, com a janela que o produziu. */
export interface CommissionReport {
  readonly since: Date;
  readonly until: Date;
  readonly conversions: readonly ShopeeConversion[];
}

export interface ReconciliationResult {
  /** conversions criadas/atualizadas e atribuídas a um grupo conhecido. */
  readonly attributed: number;
  /** conversions cujo utmContent não parseou / subId2 sem grupo → balde "fora". */
  readonly unattributed: number;
  /** conversions que SUMIRAM da janela re-puxada → marcadas `cancelada`. */
  readonly cancelled: number;
  /** anomalias: subId reportado mudou entre puxadas (atribuição IMUTÁVEL). */
  readonly attribution_anomalies: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Parse posicional do utmContent → (campanha, grupo)
// ────────────────────────────────────────────────────────────────────────────

export interface SubIdsParsed {
  /** subId1 = campanha. */
  readonly campaign: string;
  /** subId2 = grupo. */
  readonly group: string;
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
  const parts = utmContent.split("-");
  const campaign = parts[0]?.trim();
  const group = parts[1]?.trim();
  if (!campaign || !group) return null;
  return { campaign, group };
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
export async function reconcileCommission(
  accountId: string,
  rel: CommissionReport,
  opts: {
    /** subId1 → campanha_id interno. Default: identidade. */
    readonly campaignIdResolver?: (subId1: string) => string;
    /** Hook de log de anomalia (subId mudou entre puxadas). */
    readonly onAnomaly?: (info: {
      conversionId: string;
      saved: { campaignId: string; groupId: string };
      reported: { campaign: string; group: string };
    }) => void;
    readonly client?: PrismaClient;
  } = {},
): Promise<ReconciliationResult> {
  const client = opts.client ?? prismaSingleton;
  const resolveCampaign = opts.campaignIdResolver ?? ((s: string) => s);

  let attributed = 0;
  let unattributed = 0;
  let anomalies = 0;

  const seenInPull = new Set<string>();

  for (const c of rel.conversions) {
    seenInPull.add(c.conversionId);

    const parsed = parseUtmContent(c.utmContent);
    if (!parsed) {
      // utmContent não parseou → "fora da plataforma / não atribuído".
      unattributed++;
      continue;
    }

    // subId2 (grupo) resolve via subid_mapa append-only (relatórios atrasados
    // até 90d resolvem ao grupo original).
    const groupId = await readSubidMap(accountId, parsed.group, client);
    if (!groupId) {
      // subId2 desconhecido (divulgação fora do app) → balde "não atribuído".
      unattributed++;
      continue;
    }
    const campaignId = resolveCampaign(parsed.campaign);

    await withAccount(
      accountId,
      async (tx) => {
        const existing = await tx.commission.findUnique({
          where: { conversionId: c.conversionId },
          select: { campaignId: true, groupId: true },
        });

        if (existing) {
          // Atribuição IMUTÁVEL: subId reportado diferente do gravado é anomalia
          // (loga, NÃO re-atribui o grupo).
          if (existing.campaignId !== campaignId || existing.groupId !== groupId) {
            anomalies++;
            opts.onAnomaly?.({
              conversionId: c.conversionId,
              saved: existing,
              reported: { campaign: campaignId, group: groupId },
            });
          }
          // SUBSTITUI valores (não soma); estado avança ao_vivo→validada quando
          // a receita validada aparece. Re-puxar a MESMA conversion = no-op de
          // valor (idempotente).
          await tx.commission.update({
            where: { conversionId: c.conversionId },
            data: {
              liveRevenue: c.liveRevenue,
              validatedRevenue: c.validatedRevenue ?? null,
              state: c.validatedRevenue != null ? "validada" : "ao_vivo",
              windowAt: rel.until,
              // campanhaId / grupoId NÃO entram aqui — atribuição imutável.
            },
          });
        } else {
          await tx.commission.create({
            data: {
              conversionId: c.conversionId,
              accountId,
              campaignId,
              groupId,
              liveRevenue: c.liveRevenue,
              validatedRevenue: c.validatedRevenue ?? null,
              state: c.validatedRevenue != null ? "validada" : "ao_vivo",
              windowAt: rel.until,
            },
          });
        }
      },
      client,
    );
    attributed++;
  }

  // DESAPARECIMENTO/ESTORNO: conversions que existiam na janela mas sumiram desta
  // puxada → `cancelada` (não soma). Só toca linhas NÃO-canceladas (idempotente:
  // re-rodar não re-cancela nem ressuscita).
  const cancelled = await withAccount(
    accountId,
    async (tx) => {
      const inWindow = await tx.commission.findMany({
        where: {
          accountId,
          windowAt: { gte: rel.since, lte: rel.until },
          state: { not: "cancelada" },
        },
        select: { conversionId: true },
      });
      const disappeared = inWindow
        .map((x) => x.conversionId)
        .filter((id) => !seenInPull.has(id));
      if (disappeared.length === 0) return 0;
      const r = await tx.commission.updateMany({
        where: { conversionId: { in: disappeared } },
        data: { state: "cancelada" },
      });
      return r.count;
    },
    client,
  );

  return {
    attributed,
    unattributed,
    cancelled,
    attribution_anomalies: anomalies,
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
export async function registerOffPlatformCommission(
  accountId: string,
  window: { since: Date; until: Date },
  totalValidatedReport: number,
  client: PrismaClient = prismaSingleton,
): Promise<{ attributed_ours: number; rest_outside: number }> {
  return withAccount(
    accountId,
    async (tx) => {
      const agg = await tx.commission.aggregate({
        where: {
          accountId,
          state: "validada",
          windowAt: { gte: window.since, lte: window.until },
        },
        _sum: { validatedRevenue: true },
      });
      const atribuido = Number(agg._sum.validatedRevenue ?? 0);
      const restOutside = Math.max(0, totalValidatedReport - atribuido);

      // Idempotente por (conta, janela): localiza a linha da janela e substitui.
      const existing = await tx.offPlatformCommission.findFirst({
        where: { accountId, windowStart: window.since, windowEnd: window.until },
        select: { id: true },
      });
      if (existing) {
        await tx.offPlatformCommission.update({
          where: { id: existing.id },
          data: {
            totalValidatedReport,
            attributedOurs: atribuido,
            restOutside,
          },
        });
      } else {
        await tx.offPlatformCommission.create({
          data: {
            accountId,
            windowStart: window.since,
            windowEnd: window.until,
            totalValidatedReport,
            attributedOurs: atribuido,
            restOutside,
          },
        });
      }
      return { attributed_ours: atribuido, rest_outside: restOutside };
    },
    client,
  );
}

/** Re-export do tipo Prisma p/ chamadores que passem `client`. */
export type { Prisma };
