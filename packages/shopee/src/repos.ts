// Cached repos — the durable truth of the Shopee data (@divulga/db + withAccount).
//
// Four caches (01-data-model §4-5):
//  - produto_canonico   : get-or-create by (shop_id × item_id), CROSS-ACCOUNT
//                         (no conta_id, no RLS) — 1× per product, data+image.
//  - resolucao_cache    : by (account × link_cru_hash) — don't re-resolve the same.
//  - link_afiliado_cache: get-or-create by (account × product × campaign × group)
//                         — subId1=campaign and subId2=group baked-in; idempotent.
//  - subid_mapa         : (account × subid2) → group, APPEND-ONLY (a subId2 is
//                         never reused for another group — reports delayed up to
//                         90d resolve to the original group).
//
// get-or-create is IDEMPOTENT via upsert (ON CONFLICT DO NOTHING + re-read): in a
// race, the 2nd writer does not duplicate and sees the 1st's link/product.

import type { Prisma, PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";

import type { CanonicalProduct } from "./types.js";
import { hashRawLink } from "./hash.js";

// ────────────────────────────────────────────────────────────────────────────
// produto_canonico — CROSS-ACCOUNT (no RLS)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Get-or-create of the canonical product by (shop_id, item_id). Shared ACROSS
 * accounts (no conta_id) — cuts most of the central-key calls. Idempotent: in a
 * race, the conflict on UNIQUE(shop_id,item_id) makes the 2nd writer re-read the
 * 1st's row (same `id`).
 *
 * Does NOT run under withAccount (the table has no conta_id / RLS). Uses the
 * direct client.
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
    // Update the fresh data (degraded→resolved, new price) without touching the id.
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
    // race: another writer created between findUnique and create → re-read.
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
// resolucao_cache — by (account × link_cru_hash), under RLS
// ────────────────────────────────────────────────────────────────────────────

export type ResolutionOutcomeDb = "resolved" | "invalid_definitive" | "transient_failure";

export interface ResolutionRecord {
  outcome: ResolutionOutcomeDb;
  canonicalProductId?: string | null;
  attempts?: number;
  nextAttemptAt?: Date | null;
}

/** Reads the resolution cache by (account, link). `null` if not yet resolved. */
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

/** Upsert of the resolution cache by (account, link). */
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
// link_afiliado_cache — get-or-create by (account × product × campaign × group)
// ────────────────────────────────────────────────────────────────────────────

export interface AffiliateLinkKey {
  accountId: string;
  canonicalProductId: string;
  campaignId: string;
  groupId: string;
}

/**
 * ATOMIC get-or-create of the affiliate link. `generate()` only runs on a MISS —
 * so a race never generates the link twice (the 2nd writer reuses the 1st's via
 * ON CONFLICT DO NOTHING + re-read) AND never returns another campaign's link
 * (subId1=campaign is in the key). (integracao-shopee §subId/§Garantias.)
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

  // MISS → generate OUTSIDE the transaction (network call), then insert idempotently.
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
      // race: another writer inserted first → reuse ITS link (and discard the
      // one we just generated). The re-read runs in a NEW transaction — the
      // previous one was aborted by the conflict (Postgres 25P02). Deterministic:
      // the PK (account,product,campaign,group) guarantees the winner exists.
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
// subid_mapa — append-only by (account × subid2)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Registers the subId2→group map APPEND-ONLY: if the subId2 already exists, it
 * does NOT overwrite (a subId2 is never reused for another group). Idempotent:
 * rewriting the SAME (subid2→group) is a no-op.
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
      // ON CONFLICT DO NOTHING: never overwrites an existing subId2's group.
      await tx.subidMap.upsert({
        where: { accountId_subid2: { accountId, subid2 } },
        create: { accountId, subid2, groupId },
        update: {}, // append-only: does not touch the existing group
      });
    },
    client,
  );
}

/**
 * Registers the subId1→campaign map APPEND-ONLY (mirrors registerSubidMap for
 * subId2→group). The pipeline writes subId1 = safeSubId(campaign_id) — lossy
 * and namespaced — so reconciliation needs this inverse map to resolve the
 * internal campaign_id from the utmContent. Idempotent: rewriting the same pair
 * is a no-op; never overwrites an existing subId1's campaign (reports delayed up
 * to 90d resolve to the original campaign).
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
        update: {}, // append-only: does not touch the existing campaign.
      });
    },
    client,
  );
}

/** Reads the campaign_id of a subId1 (to reconcile the commission report). */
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

/** Reads the group of a subId2 (to reconcile the commission report). */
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

/** `true` if the error is a Prisma unique-constraint violation (P2002). */
export function isUniqueConflict(e: unknown): e is Prisma.PrismaClientKnownRequestError {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: string }).code === "P2002"
  );
}
