// ASSEMBLY §2 — coupon engine. montagem-do-post.md §Cupom / §Preço com desconto.
//
// Matches the coupon BEFORE applying it (shopId × product, price × minimum,
// validity, status). A dead/inapplicable coupon does NOT enter — degrades
// gracefully: the {{cupom}} block is omitted (no From/To without savings).
// Computes `priceWithCoupon`:
//   - fixed:      max(0, price − value)
//   - percent:    price × (1 − value/100), capped at the discount CEILING
// Never negative. "Zero effective discount" (priceWithCoupon == price, e.g. a
// cap of 0) also does NOT enter — without savings, it publishes without a coupon.

import type { Coupon, CanonicalProduct } from "./types.js";

/** Rounds to 2 decimals (cents) in a stable way. */
function round2(v: number): number {
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

function sameShop(a: bigint | number, b: bigint | number): boolean {
  return BigInt(a) === BigInt(b);
}

/** Result of applying the coupon: applicable + discounted price, or not. */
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
 * Applies the coupon to the product, with all eligibility guards.
 * `now` is injected for determinism (default: real clock).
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

  // Validity (optional start/end).
  if (coupon.validFrom && now < coupon.validFrom) return NO("fora da validade (antes do início)");
  if (coupon.validUntil && now > coupon.validUntil) return NO("vencido");

  // Shop restriction.
  if (
    coupon.shopIdRestriction !== null &&
    coupon.shopIdRestriction !== undefined &&
    !sameShop(coupon.shopIdRestriction, product.shopId)
  ) {
    return NO("loja não casa com a restrição do cupom");
  }

  // Minimum purchase.
  if (coupon.minPurchase !== null && coupon.minPurchase !== undefined && price < coupon.minPurchase) {
    return NO("preço abaixo do mínimo de compra");
  }

  // Discount calculation.
  let discount: number;
  if (coupon.type === "fixed_reais") {
    discount = coupon.value;
  } else {
    // percent — ceiling MANDATORY.
    if (coupon.discountCap === null || coupon.discountCap === undefined) {
      return NO("cupom percentual sem teto de desconto");
    }
    const gross = price * (coupon.value / 100);
    discount = Math.min(gross, coupon.discountCap);
  }

  discount = round2(Math.max(0, discount));
  const priceWithCoupon = round2(Math.max(0, price - discount));

  // fixed ≥ price (price would zero out) → does not enter: nothing left to publish.
  if (discount >= price) {
    return NO("desconto ≥ preço (fixo ≥ preço)");
  }
  // Zero effective discount (cap 0, no savings) → does not enter.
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
