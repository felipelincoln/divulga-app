// @divulga/shopee — the Shopee mechanism.
//
// "How to talk to Shopee": product data (central key, read-only) + conversion into
// an affiliate link (optional, the account's OWN keys). Who decides WHEN to use
// each one is the campaign (domain) — here lives only the mechanism.
//
// Module map:
//  - types       : CanonicalPair, CanonicalProduct, ResolutionOutcome (3 outcomes),
//                  AccountKeys/CentralKey, SubIds, ShopeeError.
//  - url         : canonical pair (shopId,itemId) — parse/reconstruct of the CLEAN link.
//  - client      : ShopeeClient + CentralClient(read-only) + AccountClient(generates link).
//  - real-client : REAL client — SHA256 signature + GraphQL + token-bucket +
//                  central/account separation (REAL-ONLY, no fake).
//  - from-env    : createShopeeFromEnv — the REAL-ONLY runtime factory (api/workers).
//  - signature   : SHA256(AppId+Timestamp+Payload+Secret) — REAL.
//  - graphql     : productOfferV2 / generateShortLink payloads — REAL structure.
//  - token-bucket: central key quota (global + per-account cap).
//  - anti-ssrf   : secure thumbnail fetch (blocks private/metadata IP, ...).
//  - repos       : durable caches (@divulga/db + withAccount).
//  - hash        : hash of the raw link (key of resolution_cache).

export const PACKAGE_NAME = "@divulga/shopee";

export * from "./types.js";
export * from "./url.js";
export * from "./client.js";
export * from "./signature.js";
export * from "./graphql.js";
export * from "./health.js";
export * from "./token-bucket.js";
export * from "./anti-ssrf.js";
export * from "./hash.js";

// thumbnail : composition of the card's image (sharp) from the secure image.
//             REUSES the anti-SSRF fetch from network.ts (does NOT create a raw
//             GET); returns the 192px thumb ready for the card's jpegThumbnail.
export {
  composeHero,
  composeThumbnail,
  parseImageRef,
  type ComposedHero,
  type ThumbnailMode,
  type ParsedImageRef,
} from "./thumbnail.js";

export {
  createRealShopeeClient,
  type RealClientDeps,
  type Transport,
  type HttpResponse,
  type ShortlinkResolver,
} from "./real-client.js";

// from-env : the REAL-ONLY runtime factory — builds the real ShopeeClient from
//            the environment (central key + real network I/O). It's what
//            api/workers use; there is NO more fake path.
export {
  createShopeeFromEnv,
  centralKeyFromEnv,
  defaultCentralTokenBucket,
  type CreateShopeeFromEnvOpts,
} from "./from-env.js";

// network : REAL network implementations of the injectable boundaries (native
//        fetch + node:dns). It's what production plugs into createRealShopeeClient
//        — the other half of the // VALIDATE-E2E (the actual network call).
export {
  transportFetch,
  type TransportFetchOpts,
  dnsResolverNode,
  imageFetcher,
  secureImageFetcher,
  type FetcherOpts,
  secureShortlinkResolver,
  fetchRealThumbnail,
} from "./network.js";

export {
  getOrCreateCanonicalProduct,
  readResolution,
  saveResolution,
  getOrCreateAffiliateLink,
  registerSubidMap,
  readSubidMap,
  registerSubidCampaignMap,
  readSubidCampaignMap,
  isUniqueConflict,
  type ResolutionRecord,
  type ResolutionOutcomeDb,
  type AffiliateLinkKey,
} from "./repos.js";
