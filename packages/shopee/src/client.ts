// ShopeeClient — the public interface of the Shopee mechanism.
//
// PHYSICAL SEPARATION OF CAPABILITIES (the doc's central invariant):
//   - `CentralClient` (central key, read-only) exposes ONLY `resolve` and
//     `fetchThumbnail`. Has NO link-generation method. The central key's
//     inability to generate an affiliate link is guaranteed by the TYPE (no
//     method to call) AND reinforced at runtime by the `generatesLink: false`
//     flag.
//   - `AccountClient` (the account's OWN keys) is the ONLY one that exposes
//     `generateAffiliateLink`. It exists only when there are account keys.
//   - `ShopeeClient` is the facade: always has `central`; has `account` only
//     when the account registered keys (otherwise, generic link).
//
// (integracao-shopee §Dado do produto "A instância da chave central não expõe
// geração de link — separação física de capacidades" + §Garantias "teste falha
// se a central chamar generateShortLink".)

import type { SecureThumbnail } from "./anti-ssrf.js";
import type { ResolutionOutcome, CanonicalPair, SubIds } from "./types.js";

/**
 * A normalized conversion from the Shopee report (conversionReport /
 * validatedReport). `utmContent` carries the subIds concatenated by hyphen
 * (subId1-subId2-…); reconciliation (@divulga/domain) does the positional parse.
 * `validatedRevenue` present ⇒ Shopee VALIDATED; absent/null ⇒ live projection.
 *
 * Structurally identical to the `ShopeeConversion` that `reconcileCommission`
 * consumes (metricas) — a clean seam without coupling domain↔shopee by type.
 */
export interface ShopeeConversion {
  readonly conversionId: string;
  readonly utmContent: string;
  readonly liveRevenue: number;
  readonly validatedRevenue?: number | null;
}

/** Report pull mode: live (projection) or validated (confirmed). */
export type CommissionReportMode = "live" | "validado";

/**
 * CENTRAL KEY client — read-only. Resolves/validates a product and fetches the
 * secure thumbnail. Has NO `generateAffiliateLink`: the separation is physical,
 * not conventional. The `generatesLink` flag is ALWAYS `false` here (assertable
 * at runtime).
 */
export interface CentralClient {
  /** Physical discriminator: the central NEVER generates a link. */
  readonly generatesLink: false;

  /**
   * Resolves a raw link → canonical product OR one of the 3 outcomes. It's this
   * resolution that VALIDATES the link (resolved → valid; invalid_definitive →
   * rejected; transient_failure → the campaign reschedules).
   */
  resolve(rawLink: string, accountId: string): Promise<ResolutionOutcome>;

  /**
   * Fetches the product thumbnail via the central key, with full anti-SSRF
   * defense. Independent of Shopee's auto-unfurl and of the account keys.
   */
  fetchThumbnail(imageUrl: string): Promise<SecureThumbnail>;
}

/**
 * ACCOUNT KEYS client — the ONLY bearer of the affiliate-link-generation
 * capability. Exists only when the account registered its own Shopee keys.
 */
export interface AccountClient {
  /** Physical discriminator: only this one generates a link. */
  readonly generatesLink: true;

  /**
   * Converts the product into an affiliate link UNDER the account
   * (`generateShortLink`), injecting `subId1`=campaign and `subId2`=group.
   * Commission accrues to the account. Re-signs on every call (fresh timestamp).
   * Throws `invalid_keys` if the account keys failed (→ the campaign pauses and
   * notifies, never silently falling back to generic).
   */
  generateAffiliateLink(product: CanonicalPair, subIds: SubIds): Promise<string>;

  /**
   * Pulls the ACCOUNT's commission report (`conversionReport` live /
   * `validatedReport` confirmed), paginated by `scrollId`, signed with the
   * account keys. Returns the normalized list that `reconcileCommission`
   * consumes. Window ≤ 90d (integracao-shopee §Comissão).
   */
  pullCommissionReport(p: {
    readonly since: Date;
    readonly until: Date;
    readonly mode: CommissionReportMode;
  }): Promise<readonly ShopeeConversion[]>;
}

/**
 * Facade of the Shopee mechanism for an account. `central` always present
 * (product data). `account` present only when there are account keys (optional
 * conversion). The campaign (domain) decides whether to CONVERT or not — here
 * lives only the mechanism.
 */
export interface ShopeeClient {
  readonly kind: "real";
  readonly central: CentralClient;
  /** Only when the account has its own Shopee keys (state `active`). */
  readonly account?: AccountClient;
}
