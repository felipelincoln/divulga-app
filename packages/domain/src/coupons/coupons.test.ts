// COUPONS — PURE unit tests (no DB). Pins the single source of truth in
// @divulga/contracts (coupons.ts): config validity, the apply math (fixed / percentage +
// cap / never-negative), the applicability gates (validUntil / minPurchase /
// onlyOfficialStore), and the FUTURE multi-coupon pickBestCoupon. Plus the row→item
// Decimal coercion (shape.ts). The impure service ops are exercised by the integration
// path, not here.

import { describe, expect, it } from "vitest";
import { Prisma } from "@divulga/db";
import {
  validateCouponConfig,
  isApplicable,
  couponDiscount,
  priceWithCoupon,
  pickBestCoupon,
  type CouponConfig,
  type CouponContext,
} from "@divulga/contracts";

import { rowToCoupon, type CouponRow } from "./shape.js";

const fixed = (over: Partial<CouponConfig> = {}): CouponConfig => ({
  name: "FIX",
  type: "fixed",
  value: 10,
  maxDiscount: null,
  minPurchase: null,
  validUntil: null,
  onlyOfficialStore: false,
  ...over,
});
const pct = (over: Partial<CouponConfig> = {}): CouponConfig => ({
  name: "PCT",
  type: "percentage",
  value: 20,
  maxDiscount: 15,
  minPurchase: null,
  validUntil: null,
  onlyOfficialStore: false,
  ...over,
});
const ctx = (over: Partial<CouponContext> = {}): CouponContext => ({
  price: 100,
  isOfficial: false,
  now: new Date("2026-06-28T12:00:00Z"),
  ...over,
});

describe("validateCouponConfig", () => {
  it("percentage requires a positive maxDiscount", () => {
    expect(validateCouponConfig(pct({ maxDiscount: null })).valid).toBe(false);
    expect(validateCouponConfig(pct({ maxDiscount: 0 })).valid).toBe(false);
    expect(validateCouponConfig(pct()).valid).toBe(true);
  });
  it("percentage value can't exceed 100; value must be > 0; fixed needs no cap", () => {
    expect(validateCouponConfig(pct({ value: 150 })).valid).toBe(false);
    expect(validateCouponConfig(fixed({ value: 0 })).valid).toBe(false);
    expect(validateCouponConfig(fixed()).valid).toBe(true);
  });
});

describe("apply math", () => {
  it("fixed subtracts the value; a coupon that would zero/exceed the price degrades", () => {
    expect(couponDiscount(fixed({ value: 10 }), ctx())).toBe(10);
    expect(priceWithCoupon(fixed({ value: 10 }), ctx())).toBe(90);
    // value >= price → NOT applicable (no misleading "R$ 0,00"); degrades to full price.
    expect(isApplicable(fixed({ value: 250 }), ctx({ price: 100 }))).toBe(false);
    expect(couponDiscount(fixed({ value: 250 }), ctx({ price: 100 }))).toBe(0);
    expect(priceWithCoupon(fixed({ value: 250 }), ctx({ price: 100 }))).toBe(100);
    // exactly value === price also degrades; just under it applies (positive price).
    expect(isApplicable(fixed({ value: 100 }), ctx({ price: 100 }))).toBe(false);
    expect(priceWithCoupon(fixed({ value: 99 }), ctx({ price: 100 }))).toBe(1);
  });
  it("percentage is capped in reais by maxDiscount", () => {
    expect(couponDiscount(pct({ value: 20, maxDiscount: 15 }), ctx({ price: 100 }))).toBe(15);
    expect(priceWithCoupon(pct({ value: 20, maxDiscount: 15 }), ctx({ price: 100 }))).toBe(85);
    expect(couponDiscount(pct({ value: 10, maxDiscount: 15 }), ctx({ price: 100 }))).toBe(10);
  });
});

describe("isApplicable gates", () => {
  it("respects validUntil (expired → not applicable)", () => {
    expect(isApplicable(fixed({ validUntil: new Date("2026-06-27T00:00:00Z") }), ctx())).toBe(false);
    expect(isApplicable(fixed({ validUntil: new Date("2026-06-29T00:00:00Z") }), ctx())).toBe(true);
  });
  it("respects minPurchase", () => {
    expect(isApplicable(fixed({ minPurchase: 200 }), ctx({ price: 100 }))).toBe(false);
    expect(isApplicable(fixed({ minPurchase: 50 }), ctx({ price: 100 }))).toBe(true);
  });
  it("respects onlyOfficialStore", () => {
    expect(isApplicable(fixed({ onlyOfficialStore: true }), ctx({ isOfficial: false }))).toBe(false);
    expect(isApplicable(fixed({ onlyOfficialStore: true }), ctx({ isOfficial: true }))).toBe(true);
  });
});

describe("pickBestCoupon", () => {
  it("picks the biggest discount; null when none applies", () => {
    const a = fixed({ name: "A", value: 5 });
    const b = pct({ name: "B", value: 50, maxDiscount: 30 }); // 50% of 100 capped at 30
    const c = fixed({ name: "C", value: 10 });
    expect(pickBestCoupon([a, b, c], ctx({ price: 100 }))?.name).toBe("B");
    expect(pickBestCoupon([fixed({ minPurchase: 999 })], ctx({ price: 100 }))).toBeNull();
  });
  it("tiebreaks by name ascending", () => {
    const z = fixed({ name: "Z", value: 10 });
    const a = fixed({ name: "A", value: 10 });
    expect(pickBestCoupon([z, a], ctx())?.name).toBe("A");
  });
  it("skips a coupon that would zero the price → falls back to the next positive one", () => {
    const free = fixed({ name: "FREE", value: 100 }); // would zero a R$100 product
    const real = fixed({ name: "REAL", value: 20 });
    expect(pickBestCoupon([free, real], ctx({ price: 100 }))?.name).toBe("REAL");
    expect(pickBestCoupon([free], ctx({ price: 100 }))).toBeNull();
  });
});

describe("rowToCoupon — Decimal → number", () => {
  const row: CouponRow = {
    id: "id1",
    name: "FIX10",
    type: "fixed",
    value: new Prisma.Decimal("10.00"),
    maxDiscount: null,
    minPurchase: new Prisma.Decimal("50.00"),
    validUntil: null,
    onlyOfficialStore: true,
    archivedAt: null,
    createdAt: new Date("2026-06-28T00:00:00Z"),
    updatedAt: new Date("2026-06-28T00:00:00Z"),
  };
  it("coerces Decimal to number and carries the rest", () => {
    const item = rowToCoupon(row);
    expect(item.value).toBe(10);
    expect(item.minPurchase).toBe(50);
    expect(item.maxDiscount).toBeNull();
    expect(item.onlyOfficialStore).toBe(true);
  });
});
