// ASSEMBLY §2 — coupon engine (math + eligibility).

import { describe, expect, it } from "vitest";

import { applyCoupon } from "./coupon.js";
import type { Coupon, CanonicalProduct } from "./types.js";

const PRODUCT: CanonicalProduct = {
  shopId: 100n,
  itemId: 200n,
  name: "Fone",
  price: 100,
  safeImage: "img://x",
  isOfficial: false,
  degraded: false,
};

const baseCoupon: Coupon = {
  type: "percentage",
  value: 30,
  discountCap: 50,
  code: "ACHADINHO",
  shopIdRestriction: null,
  minPurchase: null,
  validFrom: null,
  validUntil: null,
  active: true,
};

describe("percentage + cap", () => {
  it("applies 30% on R$100 = R$70 (below the cap)", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, value: 30, discountCap: 50 });
    expect(r.applicable).toBe(true);
    if (r.applicable) {
      expect(r.priceWithCoupon).toBe(70);
      expect(r.discount).toBe(30);
    }
  });

  it("caps the discount at the CAP (50% of 100 = 50, but cap 20 → price 80)", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, value: 50, discountCap: 20 });
    expect(r.applicable).toBe(true);
    if (r.applicable) expect(r.priceWithCoupon).toBe(80);
  });

  it("percentage WITHOUT cap → does not apply (cap required)", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, discountCap: null });
    expect(r.applicable).toBe(false);
  });

  it("cap 0 → effective discount zero → does not apply", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, value: 50, discountCap: 0 });
    expect(r.applicable).toBe(false);
  });
});

describe("fixed in reais", () => {
  it("fixed discount R$25 on R$100 = R$75", () => {
    const r = applyCoupon(PRODUCT, {
      ...baseCoupon,
      type: "fixed_reais",
      value: 25,
      discountCap: null,
    });
    expect(r.applicable).toBe(true);
    if (r.applicable) expect(r.priceWithCoupon).toBe(75);
  });

  it("fixed ≥ price → does not apply (no From/To without savings)", () => {
    const r = applyCoupon(PRODUCT, {
      ...baseCoupon,
      type: "fixed_reais",
      value: 100,
      discountCap: null,
    });
    expect(r.applicable).toBe(false);
  });

  it("never negative: fixed > price blocks instead of going negative", () => {
    const r = applyCoupon(PRODUCT, {
      ...baseCoupon,
      type: "fixed_reais",
      value: 999,
      discountCap: null,
    });
    expect(r.applicable).toBe(false);
  });
});

describe("eligibility (matches before applying)", () => {
  it("inactive coupon does not apply", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, active: false }).applicable).toBe(false);
  });

  it("product without price does not compute discount", () => {
    expect(applyCoupon({ ...PRODUCT, price: null }, baseCoupon).applicable).toBe(false);
  });

  it("shop restriction: different shopId → does not apply", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, shopIdRestriction: 999n }).applicable).toBe(false);
  });

  it("shop restriction: same shopId → applies", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, shopIdRestriction: 100n }).applicable).toBe(true);
  });

  it("minimum purchase not reached → does not apply", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, minPurchase: 200 }).applicable).toBe(false);
  });

  it("validity: expired does not apply", () => {
    const r = applyCoupon(
      PRODUCT,
      { ...baseCoupon, validUntil: new Date("2020-01-01") },
      new Date("2026-06-23"),
    );
    expect(r.applicable).toBe(false);
  });

  it("validity: before the start does not apply", () => {
    const r = applyCoupon(
      PRODUCT,
      { ...baseCoupon, validFrom: new Date("2030-01-01") },
      new Date("2026-06-23"),
    );
    expect(r.applicable).toBe(false);
  });

  it("validity: within the window applies", () => {
    const r = applyCoupon(
      PRODUCT,
      {
        ...baseCoupon,
        validFrom: new Date("2026-01-01"),
        validUntil: new Date("2026-12-31"),
      },
      new Date("2026-06-23"),
    );
    expect(r.applicable).toBe(true);
  });

  it("missing coupon → does not apply", () => {
    expect(applyCoupon(PRODUCT, null).applicable).toBe(false);
    expect(applyCoupon(PRODUCT, undefined).applicable).toBe(false);
  });
});

describe("rounding (cents)", () => {
  it("33% of 99.90 with high cap = 66.93", () => {
    const r = applyCoupon(
      { ...PRODUCT, price: 99.9 },
      { ...baseCoupon, value: 33, discountCap: 100 },
    );
    expect(r.applicable).toBe(true);
    // 99.90 * 0.33 = 32.967 → discount 32.97 → price 66.93
    if (r.applicable) expect(r.priceWithCoupon).toBe(66.93);
  });
});
