// REAL network implementations of the Shopee client's injectable boundaries.
//
// `real-client.ts` is pure: it takes `Transport`, `ShortlinkResolver`,
// `DnsResolver` and `Fetcher` by INJECTION and exercises signing + classification
// without network (this is what the green tests prove). THIS module is the other
// half: the concrete implementations production plugs into those boundaries,
// using native `fetch` (Node 20+) and `node:dns`. This is where the // VALIDATE-E2E
// lives — each function makes a REAL network call against Shopee, ready to fire.
//
// Production wiring:
//   import { transportFetch, secureShortlinkResolver, dnsResolverNode,
//            secureImageFetcher } from "@divulga/shopee/network";
//   const client = createRealShopeeClient({
//     central, accountKeys, accountKeysState,
//     transport: transportFetch(),
//     tokenBucket,
//     dns: dnsResolverNode,
//     fetchImage: secureImageFetcher,
//     resolveShortlink: secureShortlinkResolver(dnsResolverNode),
//   });
//
// Security (integracao-shopee §Anti-SSRF): the image fetch and the "follow
// shortlink" start from UNtrusted input → every hop revalidates host+IP. The
// anti-SSRF orchestration (allowlist, IP pinning, hop/byte caps) already lives in
// anti-ssrf.ts; here we just wire the real I/O into the `DnsResolver`/`Fetcher` hooks.

import { lookup } from "node:dns/promises";

import {
  fetchSecureThumbnail,
  resolveSecureIp,
  validatePublicUrl,
} from "./anti-ssrf.js";
import type { DnsResolver, Fetcher, FetchResponse, SecureThumbnail } from "./anti-ssrf.js";
import type { HttpResponse, ShortlinkResolver, Transport } from "./real-client.js";
import { ShopeeError } from "./types.js";
import type { CanonicalPair } from "./types.js";
import { extractCanonicalPair } from "./url.js";

// ────────────────────────────────────────────────────────────────────────────
// 1. GraphQL transport — the signed POST against ENDPOINT_BR
// ────────────────────────────────────────────────────────────────────────────

export interface TransportFetchOpts {
  /** Request timeout (ms). Default 8s — headroom for the ts's ~5min window. */
  readonly timeoutMs?: number;
  /** Injects a fetch (tests/custom undici). Default: Node's global fetch. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * REAL `Transport`: makes the GraphQL POST sending the ALREADY-signed `payload`
 * BYTE-FOR-BYTE (no re-serializing — re-serializing after signing is the #1 cause
 * of "Invalid Signature"; see signature.ts). The `headers` arrive ready
 * (Authorization SHA256 + Content-Type) from `signRequest`.
 *
 * // VALIDATE-E2E: confirm against a real credential that the BR endpoint accepts
 * exactly this shape (body = the signed string; headers = Credential/
 * Timestamp/Signature). The validation TODO is only the fine-grained format; the
 * call is already real and fires.
 */
export function transportFetch(opts: TransportFetchOpts = {}): Transport {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const doFetch = opts.fetchImpl ?? fetch;

  return async (endpoint, headers, payload): Promise<HttpResponse> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await doFetch(endpoint, {
        method: "POST",
        headers,
        // SENDS the EXACT payload that was signed (string, byte-for-byte).
        body: payload,
        signal: ctrl.signal,
        // manual redirect: the GraphQL API should not redirect; a 3xx here is an
        // anomaly, not something to follow blindly.
        redirect: "manual",
      });

      // Defensive parse: Shopee sometimes returns 5xx with an HTML (non-JSON) body.
      // The real-client classifies by `status` (>=500 → transient) and by
      // `errors[].extensions.code`; malformed JSON becomes `{}` → treated as a
      // response with no structured error, and the status decides.
      let json: unknown = {};
      const text = await resp.text();
      if (text.length > 0) {
        try {
          json = JSON.parse(text);
        } catch {
          // non-JSON body (e.g. a 5xx error page) → leave {} and let status decide.
          json = {};
        }
      }
      return { status: resp.status, json };
    } finally {
      clearTimeout(timer);
    }
    // Note: a throw here (abort/ECONNRESET/DNS) bubbles up to the caller, which
    // already classifies it as `transient_failure` (central) or key error (account).
  };
}

// ────────────────────────────────────────────────────────────────────────────
// 2. REAL DnsResolver — node:dns (all IPs, for anti-round-robin-rebinding)
// ────────────────────────────────────────────────────────────────────────────

/**
 * REAL `DnsResolver`: resolves ALL addresses (A + AAAA) of the host.
 * `resolveSecureIp` rejects the whole host if ANY IP is private — which is why
 * we return all of them, not just the first (anti round-robin rebinding).
 *
 * // VALIDATE-E2E: in egress-restricted environments `lookup(all)` may be slow;
 * the effective timeout is the hop's (Fetcher). TODO: measure and, if needed, swap
 * for `dns.resolve4/6` with its own timeout.
 */
export const dnsResolverNode: DnsResolver = async (host: string): Promise<string[]> => {
  const addresses = await lookup(host, { all: true });
  return addresses.map((e) => e.address);
};

// ────────────────────────────────────────────────────────────────────────────
// 3. REAL single-hop Fetcher — no redirect following (anti-ssrf does the following)
// ────────────────────────────────────────────────────────────────────────────

export interface FetcherOpts {
  readonly fetchImpl?: typeof fetch;
}

/**
 * REAL single-hop `Fetcher`: makes the GET with `redirect: "manual"` (the anti-SSRF
 * guard is the one that follows each Location, revalidating host+IP at every hop),
 * respects the per-hop timeout and READS the body already capped to `maxBytes`
 * (the hard limit comes from the guard; here we apply a defensive read cap via stream).
 *
 * The `pinnedIp` arrives resolved+validated by the guard. // VALIDATE-E2E: native
 * `fetch` does NOT allow forcing the connection IP (no Happy-Eyeballs override), so
 * there's a theoretical DNS-rebinding window between the lookup and the connect.
 * Production TODO: use an `undici.Agent` with `connect: { lookup }` pinning the
 * `pinnedIp` — the interface here is already ready for that (the IP arrives by
 * parameter). For now the defense is the re-lookup at each hop + rejection if ANY IP
 * of the host is private.
 */
export function imageFetcher(opts: FetcherOpts = {}): Fetcher {
  const doFetch = opts.fetchImpl ?? fetch;

  return async (url, pinnedIp, timeoutMs): Promise<FetchResponse> => {
    void pinnedIp; // see TODO above: real pinning requires a custom undici.Agent.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await doFetch(url, {
        method: "GET",
        redirect: "manual", // the guard follows the 3xx, revalidating each hop.
        signal: ctrl.signal,
      });

      // 3xx → only return the Location (the guard validates and follows). No body read.
      if (resp.status >= 300 && resp.status < 400) {
        return { status: resp.status, location: resp.headers.get("location") ?? undefined };
      }

      const contentType = resp.headers.get("content-type") ?? undefined;
      const body = resp.body ? await readWithCap(resp.body) : Buffer.from(await resp.arrayBuffer());
      return { status: resp.status, contentType, body };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Ready-made image fetcher (native fetch). */
export const secureImageFetcher: Fetcher = imageFetcher();

/**
 * Reads a ReadableStream with a HARD byte cap (anti decompression-bomb / giant
 * body during the follow). The fine-grained limit (< 600KB) is re-applied by the
 * guard; the cap here is a safety margin to avoid buffering megabytes before the
 * guard rejects.
 */
const READ_CAP_BYTES = 4 * 1024 * 1024; // 4MB — headroom over the guard's 600KB.

async function readWithCap(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > READ_CAP_BYTES) {
          throw new ShopeeError("ssrf_blocked", `body exceeded read cap ${READ_CAP_BYTES}B`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

// ────────────────────────────────────────────────────────────────────────────
// 4. REAL ShortlinkResolver — follows s.shopee.com.br → (shopId, itemId)
// ────────────────────────────────────────────────────────────────────────────

/**
 * REAL `ShortlinkResolver`: follows the shortlink (`s.shopee.com.br/<code>`)
 * MANUALLY through the same anti-SSRF guard, hop by hop, until it lands on a URL in
 * the long format from which `(shopId, itemId)` is extracted. The real anti-SSRF
 * payoff here is to REQUIRE that the final destination resolves to the expected pair
 * (integracao-shopee §Anti-SSRF "exigir que o destino final resolva pro (shopId, itemId)").
 *
 * Reuse the redirect engine from `fetchSecureThumbnail`? No: that one expects an
 * image at the end. Here we follow the 3xx with the SAME Fetcher (manual, revalidating
 * each hop) but the "end" is a product URL, not bytes. We keep the hop cap and the
 * host+IP revalidation at each Location.
 *
 * // VALIDATE-E2E: confirm against a real shortlink the number of hops and the exact
 * format of the destination URL (affiliate `/{user}/{shop}/{item}` vs `/product/...`).
 */
export function secureShortlinkResolver(
  dns: DnsResolver = dnsResolverNode,
  fetcher: Fetcher = secureImageFetcher,
  maxHops = 5,
): ShortlinkResolver {
  return async (rawLink: string): Promise<CanonicalPair | null> => {
    let currentUrl = rawLink;

    for (let hop = 0; hop <= maxHops; hop++) {
      // validates host (allowlist) + protocol, and PINS the IP revalidating each hop.
      const u = validatePublicUrl(currentUrl);
      const ip = await resolveSecureIp(u.hostname, dns);

      // maybe the current URL is ALREADY the long format (e.g. an intermediate
      // redirect that landed on a /product/{shop}/{item}).
      const directPair = extractCanonicalPair(currentUrl);
      if (directPair) return directPair;

      const resp = await fetcher(currentUrl, ip, 5_000);

      if (resp.status >= 300 && resp.status < 400) {
        if (!resp.location) {
          throw new ShopeeError("ssrf_blocked", `3xx without Location while following shortlink: ${currentUrl}`);
        }
        currentUrl = new URL(resp.location, currentUrl).toString();
        continue;
      }

      // final status (2xx/4xx): the CURRENT URL is the destination — try to extract the pair.
      return extractCanonicalPair(currentUrl);
    }

    throw new ShopeeError("ssrf_blocked", `exceeded ${maxHops} hops while following the shortlink`);
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Convenience: ready-made real thumbnail (same signature as the central hook)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Fetches the thumbnail with REAL I/O (node DNS + native fetch) behind the
 * anti-SSRF guard. It's what `RealCentral.fetchThumbnail` calls in production via the
 * `dns`/`fetchImage` hooks — also exposed here as a direct function.
 */
export async function fetchRealThumbnail(imageUrl: string): Promise<SecureThumbnail> {
  return fetchSecureThumbnail(imageUrl, { dns: dnsResolverNode, fetch: secureImageFetcher });
}
