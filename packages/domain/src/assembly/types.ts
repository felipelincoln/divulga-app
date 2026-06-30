// ASSEMBLY — input/output types (pure TS, ZERO I/O). montagem-do-post.md.
//
// Assembly is a pure function: it takes the ingredients ALREADY resolved by the
// layer above (canonical product, ready link, coupon?, template, variables) and
// returns the `Post` from @divulga/contracts. It doesn't touch the database,
// validate the link, decide affiliation, or re-compress the image — it only
// computes values and fills the template.
//
// Prices are `number` (reais, e.g. 99.9) — the coupon arithmetic lives here and
// is rounded to 2 decimals (cents). The persistence layer translates to/from
// Prisma `Decimal` at the edge; assembly stays pure and deterministic.

import type { Post, CouponConfig, VariableConfig } from "@divulga/contracts";

// ───────────────────────────────────────────────────────────────────────────
// CANONICAL PRODUCT (snapshot already resolved by the Shopee Integration).
// `safeImage` is the normalized/compressed source it delivers; assembly only
// COMPOSES the card frame over it (no re-compress/re-validate).
// `degraded` = item outside the program → generic card (decided at resolution).
// ───────────────────────────────────────────────────────────────────────────
export interface CanonicalProduct {
  /** canonical pair (shop × item) — the product's identity. */
  readonly shopId: bigint | number;
  readonly itemId: bigint | number;
  readonly name: string | null;
  /** base price in reais; null = no price (no discount computed). */
  readonly price: number | null;
  /** opaque ref/URL of the already-normalized safe image; null = no card. */
  readonly safeImage: string | null;
  /** Loja Oficial / Shopee Mall — gates `onlyOfficialStore` coupons. */
  readonly isOfficial: boolean;
  /** item outside the program → card falls back to generic (resolution decides). */
  readonly degraded: boolean;
}

// ───────────────────────────────────────────────────────────────────────────
// COUPON (manual library; applied only if applicable). Fields = data-model §6.
// validity is the start/end pair (null = no bound on that side).
// ───────────────────────────────────────────────────────────────────────────
export type CouponType = "fixed_reais" | "percentage";

export interface Coupon {
  readonly type: CouponType;
  /** R$ for fixed; percentage points (0–100) for percentage. */
  readonly value: number;
  /** discount cap in R$ — REQUIRED for percentage. */
  readonly discountCap: number | null;
  readonly code: string;
  /** shop restriction: applies only if it matches the product's shopId. */
  readonly shopIdRestriction: bigint | number | null;
  /** minimum purchase in R$ — price must reach it. */
  readonly minPurchase: number | null;
  readonly validFrom: Date | null;
  readonly validUntil: Date | null;
  /** manual status (active/inactive) — inactive doesn't apply. */
  readonly active: boolean;
}

// ───────────────────────────────────────────────────────────────────────────
// VARIABLES — per-tenant library of alternating texts. Each slug has N values;
// ONE is drawn per post DETERMINISTICALLY by id_pedido. Empty list → resolves to
// empty (the draw never fails).
// The `slug` omits the `$` (e.g. "saudacao"); the template uses `$saudacao`.
// ───────────────────────────────────────────────────────────────────────────
export interface VariableLib {
  readonly slug: string;
  readonly values: readonly string[];
}

// ───────────────────────────────────────────────────────────────────────────
// Card PREVIEW CONTROLS (campaign config). campanha.md / data-model §3.
// Defaults: title on · description on · original image · #ffffff background.
// ───────────────────────────────────────────────────────────────────────────
export type PreviewImage = "original" | "landscape";

export interface PreviewConfig {
  /** card shows the product name. */
  readonly title: boolean;
  /** card shows the price. */
  readonly description: boolean;
  /** original (native ratio) or landscape (1200×630 frame → large card). */
  readonly image: PreviewImage;
  /** landscape frame background color, hex #rrggbb (only used in landscape). */
  readonly backgroundColor: string;
}

export const PREVIEW_DEFAULT: PreviewConfig = {
  title: true,
  description: true,
  image: "original",
  backgroundColor: "#ffffff",
};

// ───────────────────────────────────────────────────────────────────────────
// Assembly INPUT — what the campaign gathers and passes in.
//   - `jobId`        : deterministic seed for the variable draw (render 1×).
//   - `templateBody` : inline template body (validated on edit; revalidated here).
//   - `link`         : ALREADY ready/validated by the layer above (generic/affiliate).
//   - `mode`         : card (link preview) vs media (image file).
// ───────────────────────────────────────────────────────────────────────────
export type PostMode = "card" | "media";

export interface AssemblyInput {
  readonly jobId: string;
  readonly product: CanonicalProduct;
  /** product link ALREADY resolved (generic or affiliate) — only inserted. */
  readonly link: string;
  /** inline template body (campaign.templateBody). */
  readonly templateBody: string;
  /** account-wide active variables (contracts shape; FNV draw by jobId). */
  readonly variables: readonly VariableConfig[];
  /** eligible coupons; the BEST applicable one is picked per product. */
  readonly coupons: readonly CouponConfig[];
  readonly preview: PreviewConfig;
  readonly mode: PostMode;
}

// ───────────────────────────────────────────────────────────────────────────
// OUTPUT — the contracts Post.
// ───────────────────────────────────────────────────────────────────────────
export interface AssemblyResult {
  readonly post: Post;
}

// Degraded branch: invalid product → assembly REFUSES to build (blocks, doesn't
// render an empty link). Thrown by `buildPost`.
export class InvalidProductError extends Error {
  constructor(reason: string) {
    super(`montagem recusada: ${reason}`);
    this.name = "ProdutoInvalidoError";
  }
}

// Malformed template (unbalanced block). Thrown by the parser.
export class MalformedTemplateError extends Error {
  constructor(reason: string) {
    super(`template mal-formado: ${reason}`);
    this.name = "TemplateMalFormadoError";
  }
}
