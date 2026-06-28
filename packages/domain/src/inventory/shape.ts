// INVENTORY — PURE shape helpers (no DB, no storage, no network). The single source
// of truth for: a product thumb's object-storage key, the WRITE snapshot from a
// resolved product, and the READ wire item (BigInt → string, Decimal → number). The
// writer, the reader AND future consumers (campaign preview, group messages) all reuse
// these — a column is added in exactly ONE place.

import type { Prisma } from "@divulga/db";
import type { CanonicalProduct } from "@divulga/shopee";

/**
 * Object key of a product's thumbnail. Account-AGNOSTIC on purpose: the canonical
 * product (and its image) is cross-account, like a public CDN — the same product sent
 * by two accounts shares one thumb.
 */
export function productThumbKey(shopId: bigint, itemId: bigint): string {
  return `products/${shopId}-${itemId}.jpg`;
}

/**
 * The per-account snapshot WRITTEN to product_inventory — denormalized from the resolved
 * product so it survives the canonical cache's TTL eviction and a later `degraded`.
 */
export interface InventorySnapshot {
  shopId: bigint;
  itemId: bigint;
  name: string | null;
  priceMin: number | null;
  commissionRate: number | null;
  shopName: string | null;
  imageUrl: string | null;
  isOfficial: boolean;
  sellerCommissionRate: number | null;
}

export function snapshotFromProduct(product: CanonicalProduct): InventorySnapshot {
  return {
    shopId: product.shopId,
    itemId: product.itemId,
    name: product.name,
    priceMin: product.priceMin,
    commissionRate: product.commissionRate,
    shopName: product.shopName,
    imageUrl: product.imageUrl,
    isOfficial: product.isOfficial ?? false,
    sellerCommissionRate: product.sellerCommissionRate ?? null,
  };
}

/**
 * The READ item served on the wire (API → web → future preview/message consumers).
 * BigInt ids → string (JSON-safe; raw BigInt throws in JSON.stringify), Decimal → number.
 */
export interface InventoryItem {
  id: string;
  name: string | null;
  priceMin: number | null;
  commissionRate: number | null;
  sellerCommissionRate: number | null;
  shopName: string | null;
  shopId: string;
  itemId: string;
  isOfficial: boolean;
  imageUrl: string | null;
  thumbUrl: string | null;
  timesSent: number;
  firstSeenAt: Date;
  lastSentAt: Date | null;
}

/** The product_inventory row fields this needs (Prisma model row, structural). */
export interface InventoryRow {
  id: string;
  name: string | null;
  priceMin: Prisma.Decimal | null;
  commissionRate: Prisma.Decimal | null;
  sellerCommissionRate: Prisma.Decimal | null;
  shopName: string | null;
  shopId: bigint;
  itemId: bigint;
  isOfficial: boolean;
  imageUrl: string | null;
  thumbStorageRef: string | null;
  timesSent: number;
  firstSeenAt: Date;
  lastSentAt: Date | null;
}

/**
 * Maps a DB row → wire item. `resolveThumb` turns the stored object-key into a public
 * URL (null when unset or storage off) — injected so this stays PURE/testable.
 */
export function toInventoryItem(
  row: InventoryRow,
  resolveThumb: (ref: string | null) => string | null,
): InventoryItem {
  return {
    id: row.id,
    name: row.name,
    priceMin: row.priceMin == null ? null : Number(row.priceMin),
    commissionRate: row.commissionRate == null ? null : Number(row.commissionRate),
    sellerCommissionRate:
      row.sellerCommissionRate == null ? null : Number(row.sellerCommissionRate),
    shopName: row.shopName,
    shopId: row.shopId.toString(),
    itemId: row.itemId.toString(),
    isOfficial: row.isOfficial,
    imageUrl: row.imageUrl,
    thumbUrl: resolveThumb(row.thumbStorageRef),
    timesSent: row.timesSent,
    firstSeenAt: row.firstSeenAt,
    lastSentAt: row.lastSentAt,
  };
}
