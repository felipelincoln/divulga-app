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

describe("percentual + teto", () => {
  it("aplica 30% sobre R$100 = R$70 (abaixo do teto)", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, value: 30, discountCap: 50 });
    expect(r.applicable).toBe(true);
    if (r.applicable) {
      expect(r.priceWithCoupon).toBe(70);
      expect(r.discount).toBe(30);
    }
  });

  it("limita o desconto ao TETO (50% de 100 = 50, mas teto 20 → preço 80)", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, value: 50, discountCap: 20 });
    expect(r.applicable).toBe(true);
    if (r.applicable) expect(r.priceWithCoupon).toBe(80);
  });

  it("percentual SEM teto → não entra (teto obrigatório)", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, discountCap: null });
    expect(r.applicable).toBe(false);
  });

  it("teto 0 → desconto efetivo zero → não entra", () => {
    const r = applyCoupon(PRODUCT, { ...baseCoupon, value: 50, discountCap: 0 });
    expect(r.applicable).toBe(false);
  });
});

describe("fixo em reais", () => {
  it("desconto fixo R$25 sobre R$100 = R$75", () => {
    const r = applyCoupon(PRODUCT, {
      ...baseCoupon,
      type: "fixed_reais",
      value: 25,
      discountCap: null,
    });
    expect(r.applicable).toBe(true);
    if (r.applicable) expect(r.priceWithCoupon).toBe(75);
  });

  it("fixo ≥ preço → não entra (sem De/Por sem economia)", () => {
    const r = applyCoupon(PRODUCT, {
      ...baseCoupon,
      type: "fixed_reais",
      value: 100,
      discountCap: null,
    });
    expect(r.applicable).toBe(false);
  });

  it("nunca negativo: fixo > preço bloqueia em vez de virar negativo", () => {
    const r = applyCoupon(PRODUCT, {
      ...baseCoupon,
      type: "fixed_reais",
      value: 999,
      discountCap: null,
    });
    expect(r.applicable).toBe(false);
  });
});

describe("elegibilidade (casa antes de aplicar)", () => {
  it("cupom inativo não entra", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, active: false }).applicable).toBe(false);
  });

  it("produto sem preço não calcula desconto", () => {
    expect(applyCoupon({ ...PRODUCT, price: null }, baseCoupon).applicable).toBe(false);
  });

  it("restrição de loja: shopId diferente → não entra", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, shopIdRestriction: 999n }).applicable).toBe(false);
  });

  it("restrição de loja: shopId igual → entra", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, shopIdRestriction: 100n }).applicable).toBe(true);
  });

  it("mínimo de compra não alcançado → não entra", () => {
    expect(applyCoupon(PRODUCT, { ...baseCoupon, minPurchase: 200 }).applicable).toBe(false);
  });

  it("validade: vencido não entra", () => {
    const r = applyCoupon(
      PRODUCT,
      { ...baseCoupon, validUntil: new Date("2020-01-01") },
      new Date("2026-06-23"),
    );
    expect(r.applicable).toBe(false);
  });

  it("validade: antes do início não entra", () => {
    const r = applyCoupon(
      PRODUCT,
      { ...baseCoupon, validFrom: new Date("2030-01-01") },
      new Date("2026-06-23"),
    );
    expect(r.applicable).toBe(false);
  });

  it("validade: dentro da janela entra", () => {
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

  it("cupom ausente → não entra", () => {
    expect(applyCoupon(PRODUCT, null).applicable).toBe(false);
    expect(applyCoupon(PRODUCT, undefined).applicable).toBe(false);
  });
});

describe("arredondamento (centavos)", () => {
  it("33% de 99.90 com teto alto = 66.93", () => {
    const r = applyCoupon(
      { ...PRODUCT, price: 99.9 },
      { ...baseCoupon, value: 33, discountCap: 100 },
    );
    expect(r.applicable).toBe(true);
    // 99.90 * 0.33 = 32.967 → discount 32.97 → price 66.93
    if (r.applicable) expect(r.priceWithCoupon).toBe(66.93);
  });
});
