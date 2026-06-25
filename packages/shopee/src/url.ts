// Shopee BR URL parsing/reconstruction — canonical pair (shopId, itemId).
//
// The posted link is ALWAYS reconstructed from the canonical pair (clean link),
// NEVER the pasted `originUrl` — so no third-party subId/affiliate embedded in
// the input link leaks into the post. (integracao-shopee §Conversão.)
//
// Confirmed BR formats (integracao-shopee §Confirmado):
//   - path:  /product/{shop}/{item}  or  /user/{shop}/{item}
//   - slug:  ...-i.{shop}.{item}
//   - affiliate: /{username}/{shop}/{item}
//   - s.shopee.com.br/<code>  → SHORTENED: requires following the redirect
//     (anti-SSRF) to land on the format above and extract (shop, item).

import type { CanonicalPair } from "./types.js";

/** Base host to reconstruct the product's clean link. */
export const SHOPEE_HOST_BR = "shopee.com.br";

/**
 * Host suffixes allowed in the remote fetch (allowlist). Only these (and only
 * http(s)) pass the anti-SSRF. (integracao-shopee §Anti-SSRF "Allowlist de
 * host por sufixo (Shopee / CDN)".)
 */
export const HOST_ALLOWLIST: readonly string[] = [
  "shopee.com.br",
  "s.shopee.com.br",
  "cf.shopee.com.br",
  "down-br.img.susercontent.com",
  "susercontent.com",
  "deo.shopeemobile.com",
];

/** Shortened-link hosts that require following the redirect to resolve. */
export const SHORTLINK_HOSTS: readonly string[] = ["s.shopee.com.br"];

/** Reconstructs the CLEAN/generic product link from the canonical pair. */
export function rebuildProductLink(pair: CanonicalPair): string {
  return `https://${SHOPEE_HOST_BR}/product/${pair.shopId.toString()}/${pair.itemId.toString()}`;
}

/**
 * Attempts to extract the canonical pair (shopId, itemId) from a Shopee BR URL
 * already in the long format. Returns `null` if it matches no known format (e.g.
 * a shortened link `s.shopee.com.br/<code>`, which needs a redirect first).
 */
export function extractCanonicalPair(url: string): CanonicalPair | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }

  // slug: ...-i.{shop}.{item}
  const slug = u.pathname.match(/-i\.(\d+)\.(\d+)(?:$|[/?#])/);
  if (slug) {
    return pairFromStrings(slug[1]!, slug[2]!);
  }

  // path: /product/{shop}/{item} | /user/{shop}/{item} | /{username}/{shop}/{item}
  const segs = u.pathname.split("/").filter((s) => s.length > 0);
  if (segs.length >= 2) {
    const last = segs[segs.length - 1]!;
    const prev = segs[segs.length - 2]!;
    if (/^\d+$/.test(last) && /^\d+$/.test(prev)) {
      return pairFromStrings(prev, last);
    }
  }

  return null;
}

function pairFromStrings(shop: string, item: string): CanonicalPair | null {
  try {
    const shopId = BigInt(shop);
    const itemId = BigInt(item);
    if (shopId <= 0n || itemId <= 0n) return null;
    return { shopId, itemId };
  } catch {
    return null;
  }
}

/** `true` if the link is from a shortened host (needs to follow the redirect). */
export function isShortlink(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return SHORTLINK_HOSTS.some((h) => host === h);
  } catch {
    return false;
  }
}
