// COUPONS — canonical PURE rules for the new coupon library (no DB, no I/O). The single
// source of truth for: the coupon config shape, whether a coupon applies to a product,
// the discount math (fixed vs percentage + cap, never negative), and — the FUTURE
// multi-coupon use — picking the BEST coupon for a product. Consumed by the coupons
// domain module (config validation) and, later, by the assembly/template path.
//
// NOT WIRED yet: a template will select several coupons and the send will pick the best
// applicable one per product (pickBestCoupon). Nothing calls these at runtime today —
// this is foundation, mirroring the contracts/groups.ts pattern (pure rules in contracts).

export type CouponKind = "fixed" | "percentage";

/** The pure, storage-agnostic coupon shape the rules operate on. */
export interface CouponConfig {
  readonly name: string;
  readonly type: CouponKind;
  /** reais to subtract (fixed) | percent points 0–100 (percentage). */
  readonly value: number;
  /** discount cap in reais — REQUIRED for percentage, ignored for fixed. */
  readonly maxDiscount: number | null;
  /** product price floor for the coupon to apply (null = no minimum). */
  readonly minPurchase: number | null;
  /** coupon expires after this instant (null = no expiry). */
  readonly validUntil: Date | null;
  /** only applies to a Loja Oficial / Shopee Mall product. */
  readonly onlyOfficialStore: boolean;
}

/** What a send knows about the product a coupon would apply to. */
export interface CouponContext {
  readonly price: number;
  readonly isOfficial: boolean;
  readonly now: Date;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Config validity (independent of any product): percentage needs a positive cap. */
export function validateCouponConfig(
  c: CouponConfig,
): { valid: true } | { valid: false; reason: string } {
  if (!c.name.trim()) return { valid: false, reason: "name obrigatório" };
  if (!(c.value > 0)) return { valid: false, reason: "value deve ser > 0" };
  if (c.type === "percentage") {
    if (c.value > 100)
      return { valid: false, reason: "percentual não pode passar de 100" };
    if (c.maxDiscount == null || !(c.maxDiscount > 0))
      return { valid: false, reason: "percentual exige maxDiscount > 0" };
  }
  if (c.minPurchase != null && c.minPurchase < 0)
    return { valid: false, reason: "minPurchase não pode ser negativo" };
  return { valid: true };
}

/** The discount a coupon WOULD give on `price`, ignoring the applicability gates. */
function rawDiscount(c: CouponConfig, price: number): number {
  if (c.type === "fixed") return round2(Math.min(c.value, price));
  // percentage — capped in reais by maxDiscount.
  const cap = c.maxDiscount ?? 0;
  return round2(Math.min(price * (c.value / 100), cap));
}

/** Whether the coupon applies (valid config + validity window + min purchase + official gate + real saving). */
export function isApplicable(c: CouponConfig, ctx: CouponContext): boolean {
  if (!validateCouponConfig(c).valid) return false;
  if (c.validUntil != null && ctx.now.getTime() > c.validUntil.getTime()) return false;
  if (c.minPurchase != null && ctx.price < c.minPurchase) return false;
  if (c.onlyOfficialStore && !ctx.isOfficial) return false;
  // The coupon must leave a POSITIVE price: a discount that zeroes (or exceeds) the
  // price degrades — no misleading "Por: R$ 0,00" post. Mirrors the legacy engine's
  // `discount >= price` reject. pickBestCoupon then falls back to the next-best one.
  const d = rawDiscount(c, ctx.price);
  return d > 0 && d < ctx.price;
}

/** The discount in reais this coupon gives (0 if it does not apply). */
export function couponDiscount(c: CouponConfig, ctx: CouponContext): number {
  return isApplicable(c, ctx) ? rawDiscount(c, ctx.price) : 0;
}

/** The price after the coupon (never negative). */
export function priceWithCoupon(c: CouponConfig, ctx: CouponContext): number {
  return round2(Math.max(0, ctx.price - couponDiscount(c, ctx)));
}

/**
 * FUTURE multi-coupon selection: the BEST applicable coupon for a product — the one with
 * the biggest discount (lowest final price), tiebroken by `name` ascending for
 * determinism (the dispatch path must be deterministic). `null` when none applies.
 */
export function pickBestCoupon(
  coupons: readonly CouponConfig[],
  ctx: CouponContext,
): CouponConfig | null {
  let best: CouponConfig | null = null;
  let bestDiscount = 0;
  for (const c of coupons) {
    const d = couponDiscount(c, ctx);
    if (d <= 0) continue;
    if (d > bestDiscount || (d === bestDiscount && best != null && c.name < best.name)) {
      best = c;
      bestDiscount = d;
    }
  }
  return best;
}
