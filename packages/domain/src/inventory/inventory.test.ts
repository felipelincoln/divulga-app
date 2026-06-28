// INVENTORY — PURE unit tests (no DB, no storage, no network). Pins the single source
// of truth in shape.ts: the thumb object-key, the WRITE snapshot, and the READ wire item
// (BigInt → string, Decimal → number, thumb resolution). The impure service ops
// (capture/list/backfill) are exercised by the integration path / live e2e, not here.

import { describe, expect, it } from "vitest";
import { Prisma } from "@divulga/db";

import {
  normalizeText,
  productThumbKey,
  snapshotFromProduct,
  toInventoryItem,
  type InventoryRow,
} from "./shape.js";

describe("productThumbKey — account-agnostic, derived from shop×item", () => {
  it("formats products/<shop>-<item>.jpg", () => {
    expect(productThumbKey(447875552n, 23593396899n)).toBe(
      "products/447875552-23593396899.jpg",
    );
  });
});

describe("snapshotFromProduct", () => {
  const base = {
    shopId: 1n,
    itemId: 2n,
    name: "Produto",
    priceMin: 9.9,
    imageUrl: "https://cdn/img.jpg",
    commissionRate: 0.05,
    shopName: "Loja",
    degraded: false,
  };

  it("carries the 8 snapshot fields and defaults isOfficial=false when absent", () => {
    expect(snapshotFromProduct(base)).toEqual({
      shopId: 1n,
      itemId: 2n,
      name: "Produto",
      priceMin: 9.9,
      commissionRate: 0.05,
      shopName: "Loja",
      imageUrl: "https://cdn/img.jpg",
      isOfficial: false,
      sellerCommissionRate: null,
    });
  });

  it("keeps isOfficial=true (Loja Oficial)", () => {
    expect(snapshotFromProduct({ ...base, isOfficial: true }).isOfficial).toBe(true);
  });

  it("a degraded product carries nulls (the caller decides not to overwrite)", () => {
    const snap = snapshotFromProduct({
      shopId: 1n,
      itemId: 2n,
      name: null,
      priceMin: null,
      imageUrl: null,
      commissionRate: null,
      shopName: null,
      degraded: true,
    });
    expect(snap.name).toBeNull();
    expect(snap.priceMin).toBeNull();
    expect(snap.isOfficial).toBe(false);
  });

  it("normalizes NBSP/whitespace in name + shopName so a normal-space search matches", () => {
    const snap = snapshotFromProduct({
      ...base,
      name: "Blusa\u00a0Feminina",
      shopName: "six\u00a0fashion",
    });
    expect(snap.name).toBe("Blusa Feminina");
    expect(snap.shopName).toBe("six fashion");
  });
});

describe("normalizeText — whitespace hygiene for storage + search", () => {
  it("collapses a non-breaking space (U+00A0) to a regular space", () => {
    expect(normalizeText("six\u00a0fashion")).toBe("six fashion");
  });

  it("collapses runs of mixed whitespace and trims the ends", () => {
    expect(normalizeText("  Loja \t\n Legal  ")).toBe("Loja Legal");
  });

  it("null / undefined / blank-only → null", () => {
    expect(normalizeText(null)).toBeNull();
    expect(normalizeText(undefined)).toBeNull();
    expect(normalizeText("  \u00a0 ")).toBeNull();
  });
});

describe("toInventoryItem — wire coercions", () => {
  const row: InventoryRow = {
    id: "id1",
    name: "Sanduicheira",
    priceMin: new Prisma.Decimal("132.90"),
    commissionRate: new Prisma.Decimal("0.0700"),
    sellerCommissionRate: new Prisma.Decimal("0.0400"),
    shopName: "Maxx Na sua Casa",
    shopId: 447875552n,
    itemId: 23593396899n,
    isOfficial: true,
    imageUrl: "https://cdn/img.jpg",
    thumbStorageRef: "products/447875552-23593396899.jpg",
    timesSent: 2,
    firstSeenAt: new Date("2026-06-28T00:00:00Z"),
    lastSentAt: new Date("2026-06-28T01:00:00Z"),
  };

  it("BigInt → string, Decimal → number, resolves the thumb URL", () => {
    const item = toInventoryItem(row, (ref) => (ref ? `http://cdn/${ref}` : null));
    expect(item.shopId).toBe("447875552");
    expect(item.itemId).toBe("23593396899");
    expect(item.priceMin).toBe(132.9);
    expect(item.commissionRate).toBe(0.07);
    expect(item.sellerCommissionRate).toBe(0.04);
    expect(item.isOfficial).toBe(true);
    expect(item.thumbUrl).toBe("http://cdn/products/447875552-23593396899.jpg");
  });

  it("null Decimal → null; null thumb ref → null URL", () => {
    const item = toInventoryItem(
      {
        ...row,
        priceMin: null,
        commissionRate: null,
        sellerCommissionRate: null,
        thumbStorageRef: null,
      },
      () => null,
    );
    expect(item.priceMin).toBeNull();
    expect(item.commissionRate).toBeNull();
    expect(item.sellerCommissionRate).toBeNull();
    expect(item.thumbUrl).toBeNull();
  });
});
