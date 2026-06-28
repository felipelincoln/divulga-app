// INVENTORY service — the single OWNER of the product_inventory table (write + read).
// Mirrors the groups module: impure ops behind one interface; NOBODY touches the table
// directly. captureInventoryItem records every resolved link (best-effort, never throws,
// so it can't break dispatch); listInventory/getInventoryItem are the read surface for
// the API AND future consumers (campaign preview, group messages); backfillInventory
// seeds the catalog from already-resolved links. The thumbnail is composed via
// @divulga/shopee (anti-SSRF + sharp) and persisted to object storage.

import type { PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";
import { composeThumbnail, type CanonicalProduct } from "@divulga/shopee";

import { inventoryStorage, thumbUrlResolver } from "./storage.js";
import {
  normalizeText,
  productThumbKey,
  snapshotFromProduct,
  toInventoryItem,
  type InventoryItem,
} from "./shape.js";

// The columns every read projects (and toInventoryItem consumes).
const ITEM_SELECT = {
  id: true,
  name: true,
  priceMin: true,
  commissionRate: true,
  sellerCommissionRate: true,
  shopName: true,
  shopId: true,
  itemId: true,
  isOfficial: true,
  imageUrl: true,
  thumbStorageRef: true,
  timesSent: true,
  firstSeenAt: true,
  lastSentAt: true,
} as const;

// Process-memo: once the bucket + public-read policy are ensured we skip it. Reset to
// false on ANY thumb failure so a lost bucket/policy is re-ensured on the next attempt.
let _bucketReady = false;

/**
 * Records a resolved product in the per-account catalog (deduped by canonical product).
 * NEVER throws — best-effort; runs before the per-group fan-out, so a DB/storage hiccup
 * here must not break dispatch. The snapshot is refreshed only on a RICH (non-degraded)
 * resolve. The thumb is fetched + composed + uploaded once per product, and retries on a
 * later send while thumbStorageRef is still null.
 */
export async function captureInventoryItem(
  accountId: string,
  canonicalProductId: string,
  product: CanonicalProduct,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  try {
    const rich = !product.degraded;
    const snapshot = snapshotFromProduct(product);
    const where = { accountId_canonicalProductId: { accountId, canonicalProductId } };

    // 1) Upsert the catalog row; learn (pre-upsert) whether a thumb is still missing.
    const before = await withAccount(
      accountId,
      async (tx) => {
        const existing = await tx.productInventory.findUnique({
          where,
          select: { thumbStorageRef: true },
        });
        await tx.productInventory.upsert({
          where,
          create: { accountId, canonicalProductId, ...snapshot, timesSent: 1, lastSentAt: new Date() },
          update: { timesSent: { increment: 1 }, lastSentAt: new Date(), ...(rich ? snapshot : {}) },
        });
        return existing;
      },
      client,
    );

    // 2) Thumbnail (best-effort): only when still missing + we have an image + storage on.
    const storage = inventoryStorage();
    if (!storage || !product.imageUrl || before?.thumbStorageRef) return;
    try {
      if (!_bucketReady) {
        await storage.ensureBucket();
        _bucketReady = true;
      }
      const thumb = await composeThumbnail(product.imageUrl, "original", "#ffffff");
      if (!thumb) return;
      const key = productThumbKey(product.shopId, product.itemId);
      await storage.put(key, thumb, "image/jpeg");
      await withAccount(
        accountId,
        (tx) => tx.productInventory.update({ where, data: { thumbStorageRef: key } }),
        client,
      );
    } catch (thumbErr) {
      // Re-arm: a bucket/policy/put failure must be re-ensured next time (the row from
      // step 1 already committed, so the catalog entry survives a thumb failure).
      _bucketReady = false;
      console.warn(`[inventory] thumb failed (${canonicalProductId}): ${String(thumbErr)}`);
    }
  } catch (err) {
    // Best-effort: a failure here must NOT break the resolve → fan-out path.
    console.warn(`[inventory] capture failed (${canonicalProductId}): ${String(err)}`);
  }
}

export interface ListInventoryOpts {
  cursor?: string;
  limit?: number;
  search?: string;
  /** Only Loja Oficial (Shopee Mall) products. */
  onlyOfficial?: boolean;
  /** Only products that pay Comissão Extra (sellerCommissionRate > 0). */
  onlyExtra?: boolean;
}

/**
 * Paginated product catalog (keyset, most-recently-sent first) — the read surface for
 * the API and future consumers. Returns wire-shaped items (thumb URL resolved).
 */
export async function listInventory(
  accountId: string,
  opts: ListInventoryOpts = {},
  client: PrismaClient = prismaSingleton,
): Promise<{ items: InventoryItem[]; nextCursor?: string }> {
  const limit = opts.limit ?? 50;
  // Normalize the term the SAME way stored text is normalized (NBSP → space, collapse,
  // trim) so "six fashion" matches a shop stored from Shopee as "six<NBSP>fashion".
  const search = normalizeText(opts.search);
  const rows = await withAccount(
    accountId,
    (tx) =>
      tx.productInventory.findMany({
        where: {
          accountId,
          // Match the product name OR the shop name (e.g. "Stanley" finds the Stanley
          // store's products even when the term isn't in the product title).
          ...(search
            ? {
                OR: [
                  { name: { contains: search, mode: "insensitive" as const } },
                  { shopName: { contains: search, mode: "insensitive" as const } },
                ],
              }
            : {}),
          ...(opts.onlyOfficial ? { isOfficial: true } : {}),
          ...(opts.onlyExtra ? { sellerCommissionRate: { gt: 0 } } : {}),
        },
        select: ITEM_SELECT,
        orderBy: [{ lastSentAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
      }),
    client,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const resolveThumb = thumbUrlResolver();
  return {
    items: page.map((r) => toInventoryItem(r, resolveThumb)),
    nextCursor: hasMore ? page[page.length - 1]!.id : undefined,
  };
}

/**
 * Single inventory item by canonical product — for campaign preview / group-message
 * rendering (future consumers). `null` if the product isn't in this account's catalog.
 */
export async function getInventoryItem(
  accountId: string,
  canonicalProductId: string,
  client: PrismaClient = prismaSingleton,
): Promise<InventoryItem | null> {
  const row = await withAccount(
    accountId,
    (tx) =>
      tx.productInventory.findUnique({
        where: { accountId_canonicalProductId: { accountId, canonicalProductId } },
        select: ITEM_SELECT,
      }),
    client,
  );
  return row ? toInventoryItem(row, thumbUrlResolver()) : null;
}

/**
 * Idempotent backfill: seed the catalog from already-resolved links that never got
 * captured (resolved before this feature existed, or whose live capture threw once).
 * CREATE-ONLY (skipDuplicates) — never overwrites a richer existing row. Thumbs are
 * left null (they self-heal on the next live send). `isOfficial` is unknown from the
 * canonical row (false) and fills on the next live resolve. Returns rows inserted.
 */
export async function backfillInventory(
  accountId: string,
  client: PrismaClient = prismaSingleton,
): Promise<number> {
  return withAccount(
    accountId,
    async (tx) => {
      const resolved = await tx.resolutionCache.findMany({
        where: { accountId, outcome: "resolved", canonicalProductId: { not: null } },
        select: { canonicalProductId: true },
      });
      const ids = [
        ...new Set(
          resolved
            .map((r) => r.canonicalProductId)
            .filter((x): x is string => x != null),
        ),
      ];
      if (ids.length === 0) return 0;
      const products = await tx.canonicalProduct.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          shopId: true,
          itemId: true,
          name: true,
          priceMin: true,
          commissionRate: true,
          shopName: true,
          imageUrl: true,
          updatedAt: true,
        },
      });
      const res = await tx.productInventory.createMany({
        data: products.map((p) => ({
          accountId,
          canonicalProductId: p.id,
          shopId: p.shopId,
          itemId: p.itemId,
          name: p.name,
          priceMin: p.priceMin,
          commissionRate: p.commissionRate,
          shopName: p.shopName,
          imageUrl: p.imageUrl,
          isOfficial: false,
          timesSent: 1,
          lastSentAt: p.updatedAt,
        })),
        skipDuplicates: true,
      });
      return res.count;
    },
    client,
  );
}
