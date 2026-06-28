// @divulga/shopee — Shopee domain types.
//
// Source of behavior: /Users/felipe/Repos/divulga/integracao-shopee.md +
// planejamento/01-data-model.md §4-5.
//
// This holds ONLY "how to talk to Shopee": the product data (via the central key,
// read-only) and the conversion into an affiliate link (optional, under the
// account's OWN keys). WHEN to use each is decided by the campaign (domain) — this
// package exposes only the mechanism.

import { z } from "zod";

// ────────────────────────────────────────────────────────────────────────────
// Product canonical pair
// ────────────────────────────────────────────────────────────────────────────

/**
 * Canonical pair `(shopId, itemId)` — the stable identity of a Shopee product.
 * The posted link is ALWAYS reconstructed from this pair (clean link), NEVER the
 * pasted `originUrl` — that way no third-party subId/affiliate embedded in the
 * inbound link leaks into the post. (integracao-shopee §Conversão "reconstruído a
 * partir do par canônico".)
 *
 * `shopId`/`itemId` are `bigint`: Shopee BR uses 64-bit ids (the schema column is
 * `bigint`). They go inline as `Int` in the GraphQL query (an Int64 variable is
 * rejected — error 10010).
 */
export interface CanonicalPair {
  readonly shopId: bigint;
  readonly itemId: bigint;
}

export const canonicalPairSchema = z.object({
  shopId: z.bigint(),
  itemId: z.bigint(),
});

// ────────────────────────────────────────────────────────────────────────────
// Canonical product (data resolved by the central key)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Product data resolved via the central key (`productOfferV2`). Fields may come
 * back null when the item is outside the affiliate program (`degraded`): a
 * link-only card, keeps sending — the click does not depend on the name.
 * (integracao-shopee §Dado do produto "Item fora do programa = inválido-
 * definitivo de DADOS, nunca erro fatal. Degrada pra card sem nome/preço".)
 */
export interface CanonicalProduct {
  readonly shopId: bigint;
  readonly itemId: bigint;
  readonly name: string | null;
  /** Minimum price in reais (raw string "12.34" → number). */
  readonly priceMin: number | null;
  readonly imageUrl: string | null;
  /** TOTAL commission rate (fraction, e.g. 0.05) — base + seller extra. */
  readonly commissionRate: number | null;
  readonly shopName: string | null;
  /** `true` when the shop is a Loja Oficial / Shopee Mall (shopType contains 1). */
  readonly isOfficial?: boolean;
  /** Seller's EXTRA commission (Comissão Xtra), fraction; > 0 → pays Comissão Extra. */
  readonly sellerCommissionRate?: number | null;
  /** Item outside the program → generic card (no name/price). */
  readonly degraded: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// The 3 OUTCOMES of resolution (consumed by the campaign)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Resolving a link has EXACTLY 3 outcomes, which the campaign consumes:
 *  - `resolved`           → valid product {name, price, image, commission};
 *                           includes the degraded case (item outside the program,
 *                           but the canonical pair resolved → keeps sending).
 *  - `invalid_definitive` → link refused (not a product / pair does not resolve).
 *  - `transient_failure`  → timeout/5xx/network. The module CLASSIFIES and RETURNS
 *                           without retrying; the campaign reschedules the retry.
 *                           (Exception: 10030 rate-limit has internal backoff before
 *                           degrading — see token-bucket.)
 * (integracao-shopee §Dado do produto "Classifica o resultado em 3 desfechos".)
 */
export type ResolutionOutcome =
  | { readonly type: "resolved"; readonly product: CanonicalProduct }
  | { readonly type: "invalid_definitive"; readonly reason: string }
  | { readonly type: "transient_failure"; readonly reason: string };

// ────────────────────────────────────────────────────────────────────────────
// Account keys (generate affiliate links) vs central key (read-only)
// ────────────────────────────────────────────────────────────────────────────

/**
 * The account's OWN Shopee keys — the ONLY bearer of the capability to generate an
 * affiliate link. The `appSecret` arrives DECRYPTED (in memory, by the signing
 * worker) — never persisted decrypted, never logged alongside the payload.
 * (integracao-shopee §Segredos / §Direção "SHA256(AppId+Timestamp+Payload+Secret)".)
 */
export interface AccountKeys {
  readonly appId: string;
  /** appSecret DECRYPTED in memory (from the KMS envelope). Never log with payload. */
  readonly appSecret: string;
}

/**
 * CENTRAL key — the platform credential, shared, used ONLY to read product data.
 * Nominally marked read-only; the PHYSICAL separation of capabilities (no link
 * generation) is guaranteed by the `CentralClient` not exposing
 * `generateAffiliateLink` (see client.ts). Here we keep only the signing material.
 */
export interface CentralKey {
  readonly appId: string;
  readonly appSecret: string;
}

// ────────────────────────────────────────────────────────────────────────────
// subId — attribution by campaign × group
// ────────────────────────────────────────────────────────────────────────────

/**
 * `subId1` = campaign, `subId2` = group. They come back concatenated in a single
 * `utmContent` separated by a HYPHEN in the report → recovered by positional
 * parse. That is why each value is alphanumeric WITHOUT hyphen/underscore (Shopee
 * rejects `-`/`_` in the subId — error 11001), ≤50 chars, namespaced.
 * (integracao-shopee §subId.)
 */
export interface SubIds {
  /** subId1 = campaign. */
  readonly campaign: string;
  /** subId2 = group. */
  readonly group: string;
}

/** Positional separator of the utmContent in the Shopee report. */
export const UTM_SEP = "-";
/** Charset/limit the subId accepts (alphanum, no `-`/`_`, ≤50). */
export const SUBID_RE = /^[A-Za-z0-9]{1,50}$/;

/** Throws if a subId violates Shopee's rule (error 11001 / positional parse). */
export function assertSubIdValid(value: string, label: string): void {
  if (!SUBID_RE.test(value)) {
    throw new ShopeeError(
      "subid_invalid",
      `subId ${label} inválido: "${value}" — precisa ser alfanumérico, sem "-"/"_", 1..50 chars (Shopee erro 11001)`,
    );
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Typed errors
// ────────────────────────────────────────────────────────────────────────────

export type ShopeeErrorKind =
  | "subid_invalid"
  | "link_invalid"
  | "transient_error"
  | "ssrf_blocked"
  | "central_does_not_generate_link" // physical INVARIANT: the central key never generates a link
  | "quota_exhausted"
  | "invalid_keys";

/** Domain error of the Shopee package — `kind` discriminates the case. */
export class ShopeeError extends Error {
  constructor(
    readonly kind: ShopeeErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "ShopeeError";
  }
}
