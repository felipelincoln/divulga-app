// Repos com cache — a verdade durável dos dados Shopee (@divulga/db + withConta).
//
// Quatro caches (01-data-model §4-5):
//  - produto_canonico   : get-or-create por (shop_id × item_id), CROSS-CONTA
//                         (sem conta_id, sem RLS) — 1× por produto, dado+imagem.
//  - resolucao_cache    : por (conta × link_cru_hash) — não re-resolver o mesmo.
//  - link_afiliado_cache: get-or-create por (conta × produto × campanha × grupo)
//                         — subId1=campanha e subId2=grupo baked-in; idempotente.
//  - subid_mapa         : (conta × subid2) → grupo, APPEND-ONLY (subId2 nunca
//                         reusado p/ outro grupo — relatórios atrasados até 90d
//                         resolvem ao grupo original).
//
// get-or-create é IDEMPOTENTE via upsert (ON CONFLICT DO NOTHING + re-leitura):
// numa corrida, o 2º writer não duplica e enxerga o link/produto do 1º.

import type { Prisma, PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";

import type { CanonicalProduct } from "./types.js";
import { hashRawLink } from "./hash.js";

// ────────────────────────────────────────────────────────────────────────────
// produto_canonico — CROSS-CONTA (sem RLS)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Get-or-create do produto canônico por (shop_id, item_id). É compartilhado
 * ENTRE contas (sem conta_id) — corta a maioria das chamadas à chave central.
 * Idempotente: numa corrida, o conflito no UNIQUE(shop_id,item_id) faz o 2º
 * writer re-ler a linha do 1º (mesmo `id`).
 *
 * NÃO roda sob withConta (a tabela não tem conta_id / RLS). Usa o client direto.
 */
export async function getOrCreateCanonicalProduct(
  prod: CanonicalProduct,
  client: PrismaClient = prismaSingleton,
): Promise<{ id: string }> {
  const existing = await client.canonicalProduct.findUnique({
    where: { shopId_itemId: { shopId: prod.shopId, itemId: prod.itemId } },
    select: { id: true },
  });
  if (existing) {
    // Atualiza o dado fresco (degradado→resolvido, preço novo) sem mexer no id.
    await client.canonicalProduct.update({
      where: { id: existing.id },
      data: productData(prod),
    });
    return existing;
  }
  try {
    const created = await client.canonicalProduct.create({
      data: { shopId: prod.shopId, itemId: prod.itemId, ...productData(prod) },
      select: { id: true },
    });
    return created;
  } catch (e) {
    // corrida: outro writer criou entre o findUnique e o create → re-lê.
    if (isUniqueConflict(e)) {
      const now = await client.canonicalProduct.findUnique({
        where: { shopId_itemId: { shopId: prod.shopId, itemId: prod.itemId } },
        select: { id: true },
      });
      if (now) return now;
    }
    throw e;
  }
}

function productData(prod: CanonicalProduct) {
  return {
    name: prod.name,
    priceMin: prod.priceMin ?? null,
    imageUrl: prod.imageUrl,
    commissionRate: prod.commissionRate ?? null,
    shopName: prod.shopName,
    degraded: prod.degraded,
    resolvedAt: new Date(),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// resolucao_cache — por (conta × link_cru_hash), sob RLS
// ────────────────────────────────────────────────────────────────────────────

export type ResolutionOutcomeDb = "resolvido" | "invalido_definitivo" | "falha_transitoria";

export interface ResolutionRecord {
  outcome: ResolutionOutcomeDb;
  canonicalProductId?: string | null;
  attempts?: number;
  nextAttemptAt?: Date | null;
}

/** Lê o cache de resolução por (conta, link). `null` se não resolvido ainda. */
export async function readResolution(
  accountId: string,
  rawLink: string,
  client: PrismaClient = prismaSingleton,
): Promise<{ outcome: ResolutionOutcomeDb; canonicalProductId: string | null; attempts: number } | null> {
  const hash = hashRawLink(rawLink);
  return withAccount(
    accountId,
    async (tx) => {
      const r = await tx.resolutionCache.findUnique({
        where: { accountId_rawLinkHash: { accountId, rawLinkHash: hash } },
        select: { outcome: true, canonicalProductId: true, attempts: true },
      });
      return r as
        | { outcome: ResolutionOutcomeDb; canonicalProductId: string | null; attempts: number }
        | null;
    },
    client,
  );
}

/** Upsert do cache de resolução por (conta, link). */
export async function saveResolution(
  accountId: string,
  rawLink: string,
  rec: ResolutionRecord,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  const hash = hashRawLink(rawLink);
  await withAccount(
    accountId,
    async (tx) => {
      await tx.resolutionCache.upsert({
        where: { accountId_rawLinkHash: { accountId, rawLinkHash: hash } },
        create: {
          accountId,
          rawLinkHash: hash,
          outcome: rec.outcome,
          canonicalProductId: rec.canonicalProductId ?? null,
          attempts: rec.attempts ?? 0,
          nextAttemptAt: rec.nextAttemptAt ?? null,
        },
        update: {
          outcome: rec.outcome,
          canonicalProductId: rec.canonicalProductId ?? null,
          attempts: rec.attempts ?? 0,
          nextAttemptAt: rec.nextAttemptAt ?? null,
        },
      });
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// link_afiliado_cache — get-or-create por (conta × produto × campanha × grupo)
// ────────────────────────────────────────────────────────────────────────────

export interface AffiliateLinkKey {
  accountId: string;
  canonicalProductId: string;
  campaignId: string;
  groupId: string;
}

/**
 * Get-or-create ATÔMICO do link de afiliado. `gerar()` só roda no MISS — assim
 * uma corrida não gera o link duas vezes (o 2º writer reusa o do 1º via
 * ON CONFLICT DO NOTHING + re-leitura) E nunca devolve o link de outra campanha
 * (subId1=campanha está na chave). (integracao-shopee §subId/§Garantias.)
 */
export async function getOrCreateAffiliateLink(
  key: AffiliateLinkKey,
  generate: () => Promise<string>,
  client: PrismaClient = prismaSingleton,
): Promise<{ shortLink: string; createdNow: boolean }> {
  const where = {
    accountId_canonicalProductId_campaignId_groupId: { ...key },
  };

  // HIT?
  const hit = await withAccount(
    key.accountId,
    (tx) => tx.affiliateLinkCache.findUnique({ where, select: { shortLink: true } }),
    client,
  );
  if (hit) return { shortLink: hit.shortLink, createdNow: false };

  // MISS → gera FORA da transação (chamada de rede), depois insere idempotente.
  const shortLink = await generate();

  try {
    return await withAccount(
      key.accountId,
      async (tx) => {
        const created = await tx.affiliateLinkCache.create({
          data: { ...key, shortLink },
          select: { shortLink: true },
        });
        return { shortLink: created.shortLink, createdNow: true };
      },
      client,
    );
  } catch (e) {
    if (isUniqueConflict(e)) {
      // corrida: outro writer inseriu primeiro → reusa o link DELE (e descarta
      // o que acabamos de gerar). A re-leitura roda numa transação NOVA — a
      // anterior foi abortada pelo conflito (Postgres 25P02). Determinístico:
      // a PK (conta,produto,campanha,grupo) garante que o vencedor existe.
      const now = await withAccount(
        key.accountId,
        (tx) => tx.affiliateLinkCache.findUnique({ where, select: { shortLink: true } }),
        client,
      );
      if (now) return { shortLink: now.shortLink, createdNow: false };
    }
    throw e;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// subid_mapa — append-only por (conta × subid2)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Registra o mapa subId2→grupo de forma APPEND-ONLY: se o subId2 já existe, NÃO
 * sobrescreve (um subId2 nunca é reusado p/ outro grupo). Idempotente: regravar
 * o MESMO (subid2→grupo) é no-op.
 */
export async function registerSubidMap(
  accountId: string,
  subid2: string,
  groupId: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    async (tx) => {
      // ON CONFLICT DO NOTHING: nunca sobrescreve o grupo de um subId2 existente.
      await tx.subidMap.upsert({
        where: { accountId_subid2: { accountId, subid2 } },
        create: { accountId, subid2, groupId },
        update: {}, // append-only: não toca o grupo existente
      });
    },
    client,
  );
}

/**
 * Registra o mapa subId1→campanha de forma APPEND-ONLY (espelha registrarSubidMapa
 * p/ subId2→grupo). O pipeline grava subId1 = subIdSeguro(campanha_id) — lossy e
 * namespaced —, então a reconciliação precisa deste mapa inverso p/ resolver o
 * campanha_id interno do utmContent. Idempotente: regravar o mesmo par é no-op;
 * nunca sobrescreve o campanha de um subId1 existente (relatórios atrasados até
 * 90d resolvem à campanha original).
 */
export async function registerSubidCampaignMap(
  accountId: string,
  subid1: string,
  campaignId: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    async (tx) => {
      await tx.subidCampaignMap.upsert({
        where: { accountId_subid1: { accountId, subid1 } },
        create: { accountId, subid1, campaignId },
        update: {}, // append-only: não toca a campanha existente.
      });
    },
    client,
  );
}

/** Lê o campanha_id de um subId1 (pra reconciliar o relatório de comissão). */
export async function readSubidCampaignMap(
  accountId: string,
  subid1: string,
  client: PrismaClient = prismaSingleton,
): Promise<string | null> {
  return withAccount(
    accountId,
    async (tx) => {
      const r = await tx.subidCampaignMap.findUnique({
        where: { accountId_subid1: { accountId, subid1 } },
        select: { campaignId: true },
      });
      return r?.campaignId ?? null;
    },
    client,
  );
}

/** Lê o grupo de um subId2 (pra reconciliar o relatório de comissão). */
export async function readSubidMap(
  accountId: string,
  subid2: string,
  client: PrismaClient = prismaSingleton,
): Promise<string | null> {
  return withAccount(
    accountId,
    async (tx) => {
      const r = await tx.subidMap.findUnique({
        where: { accountId_subid2: { accountId, subid2 } },
        select: { groupId: true },
      });
      return r?.groupId ?? null;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// helpers
// ────────────────────────────────────────────────────────────────────────────

/** `true` se o erro é violação de unique constraint do Prisma (P2002). */
export function isUniqueConflict(e: unknown): e is Prisma.PrismaClientKnownRequestError {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: string }).code === "P2002"
  );
}
