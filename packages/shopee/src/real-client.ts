// REAL Shopee Affiliate API client.
//
// What is REAL here (and testable without the network):
//  - The SHA256(AppId+Timestamp+Payload+Secret) request signature (real).
//  - The GraphQL structure of the payloads (productOfferV2 / generateShortLink).
//  - The physical SEPARATION central(read-only) vs account(generates link): the
//    central has NO link-generation method and ALWAYS injects the CENTRAL key
//    material; only the account client injects the ACCOUNT key material and calls
//    generateShortLink.
//  - The token-bucket in front of the central-key calls (global + per-account cap).
//  - The classification into the 3 outcomes + the 10030 backoff.
//
// What is // VALIDAR-E2E: the actual HTTP transport (the `Transport` is INJECTED).
// In production the transport uses fetch/undici against ENDPOINT_BR. Here it is an
// interface, so the tests exercise signing+classification without the network, and
// the real network call is a swappable detail flagged below.

import { fetchSecureThumbnail } from "./anti-ssrf.js";
import type { SecureThumbnail, DnsResolver, Fetcher } from "./anti-ssrf.js";
import { signRequest } from "./signature.js";
import type { SigningMaterial } from "./signature.js";
import type {
  CentralClient,
  AccountClient,
  ShopeeConversion,
  CommissionReportMode,
  ShopeeClient,
} from "./client.js";
import {
  bodyConversionReport,
  bodyGenerateShortLink,
  bodyProductOffer,
  bodyValidatedReport,
  errorCode,
  ENDPOINT_BR,
  ERR_RATE_LIMIT,
  ERR_NO_ACCESS,
  ERR_SUBID,
  ERRS_INVALID_SIGN,
} from "./graphql.js";
import type {
  ProductOfferNode,
  ReportResponseGraphQL,
  GraphQLResponse,
} from "./graphql.js";
import type { TokenBucket } from "./token-bucket.js";
import { assertSubIdValid, ShopeeError } from "./types.js";
import type {
  CentralKey,
  AccountKeys,
  ResolutionOutcome,
  CanonicalPair,
  CanonicalProduct,
  SubIds,
} from "./types.js";
import { isShortlink, extractCanonicalPair, rebuildProductLink } from "./url.js";

// ────────────────────────────────────────────────────────────────────────────
// Injectable HTTP transport (the // VALIDAR-E2E boundary)
// ────────────────────────────────────────────────────────────────────────────

export interface HttpResponse {
  readonly status: number;
  readonly json: unknown;
}

/**
 * Performs the GraphQL POST with the ALREADY-signed headers, sending the
 * `payload` byte-for-byte (without re-serializing). In production:
 * fetch(ENDPOINT_BR, {method:POST, headers, body: payload}). // VALIDAR-E2E the
 * real behavior of the BR endpoint.
 */
export type Transport = (
  endpoint: string,
  headers: Record<string, string>,
  payload: string,
) => Promise<HttpResponse>;

/** Resolves a raw link → canonical pair, following shortlinks via anti-SSRF. */
export type ShortlinkResolver = (rawLink: string) => Promise<CanonicalPair | null>;

export interface RealClientDeps {
  /** CENTRAL key material (read-only). */
  readonly central: CentralKey;
  /** Account keys (optional) — enables affiliate conversion. */
  readonly accountKeys?: AccountKeys;
  /** Account-key state — if not `active`, conversion throws. */
  readonly accountKeysState?: "active" | "invalid" | "revoked" | "no_access";
  readonly transport: Transport;
  readonly tokenBucket: TokenBucket;
  /** Anti-SSRF: injected DNS + image fetch. */
  readonly dns: DnsResolver;
  readonly fetchImage: Fetcher;
  /** Follows a shortlink → pair (anti-SSRF). Default: extracts from the long form. */
  readonly resolveShortlink?: ShortlinkResolver;
  readonly nowMs?: () => number;
  /** Backoff for 10030: attempts and base (ms). */
  readonly backoff?: { attempts: number; baseMs: number; sleep?: (ms: number) => Promise<void> };
}

// ────────────────────────────────────────────────────────────────────────────
// Central (read-only) — resolve + thumbnail
// ────────────────────────────────────────────────────────────────────────────

class RealCentral implements CentralClient {
  readonly generatesLink = false as const;

  constructor(private readonly d: RealClientDeps) {}

  private now(): number {
    return (this.d.nowMs ?? Date.now)();
  }

  async resolve(rawLink: string, accountId: string): Promise<ResolutionOutcome> {
    // 1. extract the canonical pair (following the shortlink if needed).
    let pair = extractCanonicalPair(rawLink);
    if (!pair && isShortlink(rawLink) && this.d.resolveShortlink) {
      try {
        pair = await this.d.resolveShortlink(rawLink);
      } catch (e) {
        // network/SSRF error while following → transient (the campaign reschedules).
        return { type: "transient_failure", reason: `seguir encurtado: ${(e as Error).message}` };
      }
    }
    if (!pair) {
      return { type: "invalid_definitive", reason: "link não é um produto Shopee resolvível" };
    }

    // 2. central-key token-bucket (global + per-account cap).
    if (!this.d.tokenBucket.tryConsume(accountId)) {
      // the central degrades to "no product data" → card with link only (resolved
      // degraded), NEVER aborts the blast. (integracao-shopee §Quota.)
      return { type: "resolved", product: degradedFrom(pair) };
    }

    // 3. call productOfferV2 with the CENTRAL key, with 10030 backoff.
    const material: SigningMaterial = this.d.central;
    const body = bodyProductOffer(pair);

    const outcome = await this.withBackoff10030(async () => {
      const ass = signRequest(material, body, this.now());
      // // VALIDAR-E2E: real POST against ENDPOINT_BR.
      const resp = await this.d.transport(ENDPOINT_BR, ass.headers, ass.payload);
      return resp;
    });

    if (outcome.type === "transient") {
      return { type: "transient_failure", reason: outcome.reason };
    }
    if (outcome.type === "rate_limit_exhausted") {
      // central: degrades to a link-only card (never aborts).
      return { type: "resolved", product: degradedFrom(pair) };
    }

    const resp = outcome.resp;
    if (resp.status >= 500) {
      return { type: "transient_failure", reason: `5xx Shopee (${resp.status})` };
    }
    const gql = resp.json as GraphQLResponse<{ productOfferV2?: { nodes?: ProductOfferNode[] } }>;

    const nodes = gql.data?.productOfferV2?.nodes;
    if (!nodes || nodes.length === 0) {
      // "no node" = item outside the program → DEGRADE (card without name/price),
      // keep sending. NOT a fatal error. (integracao-shopee §Dado do produto.)
      return { type: "resolved", product: degradedFrom(pair) };
    }

    return { type: "resolved", product: productFromNode(pair, nodes[0]!) };
  }

  async fetchThumbnail(imageUrl: string): Promise<SecureThumbnail> {
    return fetchSecureThumbnail(imageUrl, { dns: this.d.dns, fetch: this.d.fetchImage });
  }

  /** Exponential backoff + jitter on 10030; other errors classify directly. */
  private async withBackoff10030(
    perform: () => Promise<HttpResponse>,
  ): Promise<
    | { type: "ok"; resp: HttpResponse }
    | { type: "transient"; reason: string }
    | { type: "rate_limit_exhausted"; reason: string }
  > {
    const cfg = this.d.backoff ?? { attempts: 3, baseMs: 200 };
    const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    for (let attempt = 0; attempt <= cfg.attempts; attempt++) {
      let resp: HttpResponse;
      try {
        resp = await perform();
      } catch (e) {
        return { type: "transient", reason: `rede: ${(e as Error).message}` };
      }
      const gql = resp.json as GraphQLResponse<unknown>;
      if (errorCode(gql) === ERR_RATE_LIMIT) {
        if (attempt < cfg.attempts) {
          const wait = cfg.baseMs * 2 ** attempt + Math.floor(Math.random() * cfg.baseMs);
          await sleep(wait);
          continue;
        }
        return { type: "rate_limit_exhausted", reason: "10030 esgotou o backoff" };
      }
      return { type: "ok", resp };
    }
    return { type: "rate_limit_exhausted", reason: "10030 esgotou o backoff" };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Account — generateAffiliateLink (the ONLY bearer of the capability)
// ────────────────────────────────────────────────────────────────────────────

class RealAccount implements AccountClient {
  readonly generatesLink = true as const;

  constructor(
    private readonly keys: AccountKeys,
    private readonly transport: Transport,
    private readonly now: () => number,
  ) {}

  async generateAffiliateLink(product: CanonicalPair, subIds: SubIds): Promise<string> {
    assertSubIdValid(subIds.campaign, "campaign (subId1)");
    assertSubIdValid(subIds.group, "group (subId2)");

    // originUrl = CLEAN link rebuilt from the pair (NEVER the pasted originUrl).
    const originUrl = rebuildProductLink(product);
    const body = bodyGenerateShortLink(originUrl, subIds);

    // Re-sign IMMEDIATELY before sending (fresh timestamp; never reuses a
    // signature across calls). Signs with the ACCOUNT keys.
    const material: SigningMaterial = this.keys;
    const ass = signRequest(material, body, this.now());

    // // VALIDAR-E2E: real POST against ENDPOINT_BR.
    const resp = await this.transport(ENDPOINT_BR, ass.headers, ass.payload);

    // gateway 5xx = transient network failure, NOT a key failure — does not
    // pause the account over an endpoint hiccup. Becomes transient_error (the
    // campaign reschedules), separate from the key signal.
    if (resp.status >= 500) {
      throw new ShopeeError("transient_error", `generateShortLink 5xx (${resp.status})`);
    }

    const gql = resp.json as GraphQLResponse<{ generateShortLink?: { shortLink?: string } }>;
    const code = errorCode(gql);
    if (code != null) {
      throw errorFromConversionCode(code);
    }
    const short = gql.data?.generateShortLink?.shortLink;
    if (!short) {
      throw new ShopeeError("invalid_keys", "generateShortLink without shortLink in the response");
    }
    return short;
  }

  async pullCommissionReport(p: {
    since: Date;
    until: Date;
    mode: CommissionReportMode;
  }): Promise<readonly ShopeeConversion[]> {
    const out: ShopeeConversion[] = [];
    let scrollId: string | undefined;

    do {
      // live: window [since,until] in seconds. validated: NO window — the
      // validatedReport takes no time args and scans the WHOLE validated set by
      // scrollId (since/until are ignored here; reconciliation is idempotent by
      // conversionId).
      const body =
        p.mode === "validado"
          ? bodyValidatedReport(scrollId)
          : bodyConversionReport(unixSec(p.since), unixSec(p.until), scrollId);

      // Re-sign on EACH page (fresh timestamp). Signs with the ACCOUNT keys.
      const material: SigningMaterial = this.keys;
      const ass = signRequest(material, body, this.now());

      // // VALIDAR-E2E: real POST against ENDPOINT_BR.
      const resp = await this.transport(ENDPOINT_BR, ass.headers, ass.payload);

      // gateway 5xx = transient (the campaign/scheduler reschedules), NOT a key
      // failure — does not pause the account over an endpoint hiccup.
      if (resp.status >= 500) {
        throw new ShopeeError("transient_error", `commission report 5xx (${resp.status})`);
      }

      const gql = resp.json as GraphQLResponse<ReportResponseGraphQL>;
      const code = errorCode(gql);
      if (code != null) {
        // auth/no-access errors → key signal (invalid_keys).
        throw errorFromConversionCode(code);
      }

      const pg = gql.data?.conversionReport ?? gql.data?.validatedReport;
      for (const n of pg?.nodes ?? []) {
        out.push({
          conversionId: n.conversionId,
          utmContent: n.utmContent ?? "",
          liveRevenue: parseReais(n.totalCommission),
          // In validatedReport `totalCommission` IS ALREADY the validated
          // commission (the whole report is the validated set); there is no
          // `validatedCommission` field. Live has no validated revenue.
          validatedRevenue:
            p.mode === "validado" ? parseReais(n.totalCommission) : null,
        });
      }
      scrollId =
        pg?.pageInfo.hasNextPage && pg.pageInfo.scrollId
          ? pg.pageInfo.scrollId
          : undefined;
    } while (scrollId);

    return out;
  }
}

/** Unix in SECONDS (Shopee uses seconds; the report window is in seconds). */
function unixSec(d: Date): number {
  return Math.floor(d.getTime() / 1000);
}

/** Reais (string "12.34") → number; missing/NaN → 0. */
function parseReais(v: string | null | undefined): number {
  if (v == null) return 0;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

// ────────────────────────────────────────────────────────────────────────────
// Mapping helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Maps the `generateShortLink` error code (affiliate conversion, ACCOUNT keys)
 * to the right `ShopeeError`. Every conversion failure is classified SEPARATELY
 * from the 3 product outcomes — it is the "key signal" that the producer
 * consumes on its own (integracao-shopee §Conversão / §Ciclo de vida):
 *  - 10030 rate-limit on the ACCOUNT keys = key failure → pause+notify (does NOT
 *    silently fall back to generic; otherwise it would strip the account's commission).
 *  - 10035 no-access = Open API not approved → invalid keys (pause).
 *  - 10020/10024 invalid sign = signature → invalid keys (pause).
 *  - 11001 subId = our own namespacing bug (should never get past the assert).
 *  - default = invalid key.
 */
function errorFromConversionCode(code: number): ShopeeError {
  if (code === ERR_RATE_LIMIT) {
    return new ShopeeError("invalid_keys", `Shopee rate-limit (10030) on the account keys`);
  }
  if (code === ERR_NO_ACCESS) {
    return new ShopeeError("invalid_keys", `Shopee no access to the Open API (10035)`);
  }
  if (ERRS_INVALID_SIGN.includes(code)) {
    return new ShopeeError("invalid_keys", `Shopee invalid signature (${code})`);
  }
  if (code === ERR_SUBID) {
    return new ShopeeError("subid_invalid", `Shopee rejected the subId (11001)`);
  }
  return new ShopeeError("invalid_keys", `Shopee failed (code ${code})`);
}

function degradedFrom(pair: CanonicalPair): CanonicalProduct {
  return {
    shopId: pair.shopId,
    itemId: pair.itemId,
    name: null,
    priceMin: null,
    imageUrl: null,
    commissionRate: null,
    shopName: null,
    degraded: true,
  };
}

function productFromNode(pair: CanonicalPair, node: ProductOfferNode): CanonicalProduct {
  const priceMin = node.priceMin != null ? Number.parseFloat(node.priceMin) : null;
  const commission = node.commissionRate != null ? Number.parseFloat(node.commissionRate) : null;
  const sellerComm =
    node.sellerCommissionRate != null ? Number.parseFloat(node.sellerCommissionRate) : null;
  return {
    shopId: pair.shopId,
    itemId: pair.itemId,
    name: node.productName ?? null,
    priceMin: priceMin != null && Number.isFinite(priceMin) ? priceMin : null,
    imageUrl: node.imageUrl ?? null,
    commissionRate: commission != null && Number.isFinite(commission) ? commission : null,
    shopName: node.shopName ?? null,
    // shopType list contains 1 → Loja Oficial (Shopee Mall).
    isOfficial: Array.isArray(node.shopType) && node.shopType.includes(1),
    // seller's extra commission (Comissão Xtra); > 0 → pays Comissão Extra.
    sellerCommissionRate: sellerComm != null && Number.isFinite(sellerComm) ? sellerComm : null,
    degraded: false,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Factory
// ────────────────────────────────────────────────────────────────────────────

/**
 * Builds the REAL ShopeeClient. The account client (`account`) is exposed only
 * when there are `accountKeys` AND the state is `active` — otherwise, generic
 * link (the facade does not expose conversion). The central is always read-only.
 */
export function createRealShopeeClient(deps: RealClientDeps): ShopeeClient {
  const central = new RealCentral(deps);
  const now = deps.nowMs ?? Date.now;

  let account: AccountClient | undefined;
  if (deps.accountKeys && (deps.accountKeysState ?? "no_access") === "active") {
    account = new RealAccount(deps.accountKeys, deps.transport, now);
  }

  return {
    kind: "real",
    central,
    ...(account ? { account } : {}),
  };
}
