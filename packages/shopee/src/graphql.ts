// Shopee Affiliate API GraphQL payloads — REAL structure.
//
// (integracao-shopee §Confirmado, live against the BR endpoint.)
//  - productOfferV2(itemId:<Int>, shopId:<Int>){nodes{productName priceMin
//    imageUrl commissionRate shopName shopType sellerCommissionRate}} — itemId/shopId
//    go INLINE as Int (an Int64 variable is rejected — error 10010). Result in nodes[].
//    `shopType` is an int list: 1 = Official (Loja Oficial / Shopee Mall), 2 =
//    Preferred, 4 = Preferred Plus. `commissionRate` is the TOTAL; `sellerCommissionRate`
//    is the seller's EXTRA (Comissão Xtra) on top of Shopee's base — > 0 means the
//    product pays Comissão Extra.
//  - generateShortLink(input:{originUrl, subIds[]}){shortLink} (≤5 subIds).
//
// The body is serialized ONCE and signed byte-for-byte (see assinatura.ts:
// re-serializing after signing is the nº1 cause of "Invalid Signature").

import type { CanonicalPair, SubIds } from "./types.js";

export const ENDPOINT_BR = "https://open-api.affiliate.shopee.com.br/graphql";

/** Relevant Shopee error codes (integracao-shopee). */
export const ERR_RATE_LIMIT = 10030; // rate-limit → internal backoff
export const ERR_INT64 = 10010; // Int64 rejected (id must go inline as Int)
export const ERR_SUBID = 11001; // subId with `-`/`_`
export const ERR_NO_ACCESS = 10035; // Open API not approved (no-access)
// Invalid signature — re-serialized body, ts in ms, or clock outside the ~5min
// window (integracao-shopee §Direção "nº1 cause of Invalid Signature"). Shopee
// reports the signature failure under more than one code depending on the
// version; we treat the set as "invalid sign".
export const ERR_INVALID_SIGN = 10020;
export const ERRS_INVALID_SIGN: readonly number[] = [10020, 10024];

/**
 * Builds the JSON body of the `productOfferV2` query. itemId/shopId go INLINE in
 * the query as Int (not as a variable) — confirmed requirement (error 10010).
 * Since they're validated numerics (bigint), there's no string injection.
 */
export function bodyProductOffer(pair: CanonicalPair): string {
  const query =
    `{productOfferV2(itemId:${pair.itemId.toString()},shopId:${pair.shopId.toString()})` +
    `{nodes{productName priceMin imageUrl commissionRate shopName shopType sellerCommissionRate}}}`;
  return JSON.stringify({ query });
}

/**
 * Builds the body of the `generateShortLink` mutation. `originUrl` is the CLEAN
 * link reconstructed from the canonical pair; `subIds` = [campaign, group]
 * (subId1, subId2) by position. The caller has already validated the subIds
 * (alphanumeric, no `-`/`_`).
 *
 * The args go INLINE (not via `variables`): Shopee BR's GraphQL rejects the
 * `$input:GenerateShortLinkInput!` type declaration ("Unknown type") — it only
 * accepts the inline literal input, like `productOfferV2`.
 * Validated e2e against the BR endpoint. `JSON.stringify` on each value escapes
 * quotes/unicode; the body is signed byte-for-byte (don't re-serialize after).
 */
export function bodyGenerateShortLink(originUrl: string, subIds: SubIds): string {
  const subs = [subIds.campaign, subIds.group].map((s) => JSON.stringify(s)).join(",");
  const query =
    `mutation{generateShortLink(input:{originUrl:${JSON.stringify(originUrl)},subIds:[${subs}]}){shortLink}}`;
  return JSON.stringify({ query });
}

/** Shape of the node returned by productOfferV2. */
export interface ProductOfferNode {
  productName?: string | null;
  priceMin?: string | null; // reais as a string
  imageUrl?: string | null;
  commissionRate?: string | null;
  shopName?: string | null;
  /** Shop tier list: 1 = Official (Loja Oficial / Shopee Mall), 2 = Preferred, 4 = Preferred Plus. */
  shopType?: number[] | null;
  /** Seller's EXTRA commission (Comissão Xtra) on top of Shopee's base; > 0 → Comissão Extra. */
  sellerCommissionRate?: string | null;
}

export interface GraphQLResponse<T> {
  data?: T;
  errors?: ReadonlyArray<{ message?: string; extensions?: { code?: number } }>;
}

/** Extracts the 1st error code from the GraphQL response, if any. */
export function errorCode(resp: GraphQLResponse<unknown>): number | undefined {
  return resp.errors?.find((e) => e.extensions?.code != null)?.extensions?.code;
}
