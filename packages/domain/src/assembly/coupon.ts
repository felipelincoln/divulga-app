// MONTAGEM §2 — engine de cupom. montagem-do-post.md §Cupom / §Preço com desconto.
//
// Casa o cupom ANTES de aplicar (shopId × produto, preço × mínimo, validade,
// status). Cupom morto/inaplicável NÃO entra — degrada gracioso: o bloco
// {{cupom}} é omitido (sem De/Por sem economia). Calcula `preco_com_cupom`:
//   - fixo:       max(0, preço − valor)
//   - percentual: preço × (1 − valor/100), limitado ao TETO de desconto
// Nunca negativo. "Desconto efetivo zero" (preço_com_cupom == preço, p.ex.
// teto 0) também NÃO entra — sem economia, divulga sem cupom.

import type { Coupon, CanonicalProduct } from "./types.js";

/** Arredonda a 2 casas (centavos) de forma estável. */
function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

function sameShop(a: bigint | number, b: bigint | number): boolean {
  return BigInt(a) === BigInt(b);
}

/** Resultado da aplicação do cupom: aplicável + preço com desconto, ou não. */
export type AppliedCoupon =
  | {
      readonly applicable: true;
      readonly code: string;
      readonly priceWithCoupon: number;
      readonly discount: number;
    }
  | { readonly applicable: false; readonly reason: string };

const NO = (reason: string): AppliedCoupon => ({ applicable: false, reason });

/**
 * Aplica o cupom ao produto, com todas as guardas de elegibilidade.
 * `agora` é injetado p/ determinismo (default: relógio real).
 */
export function applyCoupon(
  product: CanonicalProduct,
  coupon: Coupon | null | undefined,
  now: Date = new Date(),
): AppliedCoupon {
  if (!coupon) return NO("sem cupom");
  if (!coupon.active) return NO("cupom inativo/desabilitado");

  const price = product.price;
  if (price === null || price <= 0) return NO("produto sem preço");

  // Validade (início/fim opcionais).
  if (coupon.validFrom && now < coupon.validFrom) return NO("fora da validade (antes do início)");
  if (coupon.validUntil && now > coupon.validUntil) return NO("vencido");

  // Restrição de loja.
  if (
    coupon.shopIdRestriction !== null &&
    coupon.shopIdRestriction !== undefined &&
    !sameShop(coupon.shopIdRestriction, product.shopId)
  ) {
    return NO("loja não casa com a restrição do cupom");
  }

  // Mínimo de compra.
  if (coupon.minPurchase !== null && coupon.minPurchase !== undefined && price < coupon.minPurchase) {
    return NO("preço abaixo do mínimo de compra");
  }

  // Cálculo do desconto.
  let discount: number;
  if (coupon.type === "fixed_reais") {
    discount = coupon.value;
  } else {
    // percentual — teto OBRIGATÓRIO.
    if (coupon.discountCap === null || coupon.discountCap === undefined) {
      return NO("cupom percentual sem teto de desconto");
    }
    const gross = price * (coupon.value / 100);
    discount = Math.min(gross, coupon.discountCap);
  }

  discount = round2(Math.max(0, discount));
  const priceWithCoupon = round2(Math.max(0, price - discount));

  // fixo ≥ preço (preço zeraria) → não entra: não sobra produto pra divulgar.
  if (discount >= price) {
    return NO("desconto ≥ preço (fixo ≥ preço)");
  }
  // Desconto efetivo zero (teto 0, sem economia) → não entra.
  if (priceWithCoupon >= price || discount <= 0) {
    return NO("desconto efetivo zero");
  }

  return {
    applicable: true,
    code: coupon.code,
    priceWithCoupon,
    discount: round2(price - priceWithCoupon),
  };
}
