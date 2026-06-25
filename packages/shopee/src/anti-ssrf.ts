// Anti-SSRF — secure fetch of the product thumbnail.
//
// Every URL followed starts from UNTRUSTED input (shortened link, `imageUrl` from
// the response, link pasted into the ingestion group). Layered defense, applied at
// ALL fetch points (integracao-shopee §Anti-SSRF):
//  1. http(s) only + host allowlist by suffix (Shopee/CDN).
//  2. Resolve DNS and REJECT private/loopback/link-local/metadata IPs
//     (169.254.169.254, internal ranges) — classic anti-SSRF.
//  3. Pin the IP + revalidate at EVERY redirect hop (anti DNS-rebinding); follow
//     manually, validating each Location; leaving the allowlist at any hop →
//     refuse.
//  4. Redirect cap (≤5), total/per-hop timeout, byte LIMIT read during the follow
//     (not only on the download).
//  5. Dimension/pixel limit BEFORE the decode (anti decompression-bomb) +
//     JPEG re-encode.
//
// DNS resolution and fetch are INJECTED (DnsResolver/Fetcher) — so the tests block
// a private IP without a real network, and the production impl uses node:dns/undici.
// The real network calls are marked // VALIDAR-E2E.

import { isIP } from "node:net";

import { ShopeeError } from "./types.js";
import { HOST_ALLOWLIST } from "./url.js";

// ────────────────────────────────────────────────────────────────────────────
// Policy
// ────────────────────────────────────────────────────────────────────────────

export interface ThumbnailPolicy {
  /** Cap on followed redirects. (integracao-shopee "≤ 5".) */
  readonly maxRedirects: number;
  /** Byte limit read during the follow + download. (< 600KB final.) */
  readonly maxBytes: number;
  /** Minimum dimension of the shorter side (px). (≥ 300px.) */
  readonly minDim: number;
  /** Maximum aspect ratio (≤ 4:1). */
  readonly maxAspect: number;
  /** Maximum pixels before the decode (anti decompression-bomb). */
  readonly maxPixels: number;
  /** Total + per-hop timeout (ms). */
  readonly timeoutMs: number;
}

export const DEFAULT_THUMBNAIL_POLICY: ThumbnailPolicy = {
  maxRedirects: 5,
  maxBytes: 600 * 1024, // < 600KB
  minDim: 300,
  maxAspect: 4,
  maxPixels: 8000 * 8000, // cap before the decode
  timeoutMs: 5000,
};

// ────────────────────────────────────────────────────────────────────────────
// Network injection (testable)
// ────────────────────────────────────────────────────────────────────────────

/** Resolves a host -> list of IPs (node:dns in prod; mock in tests). */
export type DnsResolver = (host: string) => Promise<string[]>;

export interface FetchResponse {
  readonly status: number;
  /** Location on 3xx (to follow manually). */
  readonly location?: string;
  readonly contentType?: string;
  /** Body already read (respecting maxBytes). Empty on 3xx. */
  readonly body?: Buffer;
}

/** Fetch of ONE hop (without following redirects — the guard is what follows). */
export type Fetcher = (url: string, pinnedIp: string, timeoutMs: number) => Promise<FetchResponse>;

export interface SecureThumbnail {
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly contentType: string;
  /** Re-encoded JPEG (// VALIDAR-E2E the real re-encode with sharp). */
  readonly jpeg: Buffer;
}

// ────────────────────────────────────────────────────────────────────────────
// 1. host allowlist + http(s)
// ────────────────────────────────────────────────────────────────────────────

export function hostInAllowlist(host: string): boolean {
  const h = host.toLowerCase();
  return HOST_ALLOWLIST.some((suf) => h === suf || h.endsWith(`.${suf}`));
}

export function validatePublicUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ShopeeError("ssrf_blocked", `URL inválida: ${url}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ShopeeError("ssrf_blocked", `protocolo não permitido: ${u.protocol}`);
  }
  if (!hostInAllowlist(u.hostname)) {
    throw new ShopeeError("ssrf_blocked", `host fora da allowlist: ${u.hostname}`);
  }
  return u;
}

// ────────────────────────────────────────────────────────────────────────────
// 2. private/loopback/link-local/metadata IP
// ────────────────────────────────────────────────────────────────────────────

/**
 * `true` if the IP is private/loopback/link-local/metadata/reserved — a FORBIDDEN
 * destination. Covers IPv4 (10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10,
 * 0/8, multicast/reserved) and IPv6 (::1, fc00::/7 ULA, fe80::/10 link-local,
 * ::ffff:0:0/96 mapped → re-evaluates the embedded v4).
 */
export function isPrivateIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return ipv4Private(ip);
  if (fam === 6) return ipv6Private(ip);
  // Not a literal IP → treat as unsafe (should have been resolved beforehand).
  return true;
}

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map((x) => Number.parseInt(x, 10));
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) {
    return true; // malformed → unsafe
  }
  const [a, b] = p as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // 10/8 private
  if (a === 127) return true; // 127/8 loopback
  if (a === 169 && b === 254) return true; // 169.254/16 link-local + metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 private
  if (a === 192 && b === 168) return true; // 192.168/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a >= 224) return true; // 224/4 multicast + 240/4 reserved
  return false;
}

function ipv6Private(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true; // loopback / unspecified
  // mapped/compatible IPv4 → re-evaluate the embedded v4.
  const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Private(mapped[1]!);
  if (lower.startsWith("fe80") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return true; // fe80::/10 link-local
  }
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7 ULA
  if (lower.startsWith("ff")) return true; // ff00::/8 multicast
  return false;
}

/** Resolves the host and returns the 1st IP, refusing if ANY IP is private. */
export async function resolveSecureIp(host: string, dns: DnsResolver): Promise<string> {
  const ips = await dns(host);
  if (ips.length === 0) {
    throw new ShopeeError("ssrf_blocked", `DNS sem resposta p/ ${host}`);
  }
  // If ANY of the host's IPs is private, refuse the entire host (anti round-robin
  // rebinding: it's not enough for just the 1st IP to be public).
  for (const ip of ips) {
    if (isPrivateIp(ip)) {
      throw new ShopeeError("ssrf_blocked", `host ${host} resolve p/ IP privado ${ip}`);
    }
  }
  return ips[0]!;
}

// ────────────────────────────────────────────────────────────────────────────
// 5. dimension before the decode (JPEG/PNG/GIF/WebP) + aspect ratio
// ────────────────────────────────────────────────────────────────────────────

export interface Dimensions {
  readonly width: number;
  readonly height: number;
}

/**
 * Reads the image dimensions from the header WITHOUT decoding the whole pixel
 * buffer (anti decompression-bomb). Supports PNG, GIF, JPEG (SOF0/2). Returns
 * `null` if it can't extract them — the caller refuses.
 */
export function readDimensions(buf: Buffer): Dimensions | null {
  // PNG: signature + IHDR (width/height big-endian at offsets 16/20).
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF: "GIF8" + width/height little-endian at offsets 6/8.
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
  ) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG: scans markers until a SOF (0xC0..0xCF except C4/C8/CC).
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = buf[off + 1]!;
      // SOF markers (exclui C4 DHT, C8 JPG, CC DAC).
      if (
        marker >= 0xc0 && marker <= 0xcf &&
        marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      ) {
        const height = buf.readUInt16BE(off + 5);
        const width = buf.readUInt16BE(off + 7);
        return { width, height };
      }
      // skip the segment: length at off+2 (big-endian, includes the 2 bytes).
      const len = buf.readUInt16BE(off + 2);
      off += 2 + len;
    }
  }
  return null;
}

/** Validates minimum dimension, aspect ratio and pixel cap. Throws if violated. */
export function validateDimensions(d: Dimensions, policy: ThumbnailPolicy): void {
  if (d.width <= 0 || d.height <= 0) {
    throw new ShopeeError("ssrf_blocked", "dimensão inválida (0)");
  }
  if (d.width * d.height > policy.maxPixels) {
    throw new ShopeeError("ssrf_blocked", `imagem excede teto de pixels (${d.width}x${d.height})`);
  }
  const smaller = Math.min(d.width, d.height);
  if (smaller < policy.minDim) {
    throw new ShopeeError("ssrf_blocked", `lado menor ${smaller}px < mínimo ${policy.minDim}px`);
  }
  const aspect = Math.max(d.width, d.height) / Math.min(d.width, d.height);
  if (aspect > policy.maxAspect) {
    throw new ShopeeError("ssrf_blocked", `razão de aspecto ${aspect.toFixed(2)} > ${policy.maxAspect}:1`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Orchestration: follow redirects manually, validating each hop
// ────────────────────────────────────────────────────────────────────────────

/**
 * Fetches the thumbnail with full anti-SSRF defense. Follows redirects MANUALLY,
 * revalidating host+IP at each hop (anti DNS-rebinding), respecting the
 * redirect/byte/timeout caps, and validates content-type/dimension/aspect before
 * "re-encoding".
 *
 * The real JPEG re-encode (sharp) stays // VALIDAR-E2E — here we validate the
 * received buffer against the policy and return it as `jpeg` (in prod, sharp
 * actually re-encodes, stripping embedded metadata/payloads).
 */
export async function fetchSecureThumbnail(
  initialUrl: string,
  deps: { dns: DnsResolver; fetch: Fetcher; policy?: ThumbnailPolicy },
): Promise<SecureThumbnail> {
  const policy = deps.policy ?? DEFAULT_THUMBNAIL_POLICY;
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= policy.maxRedirects; hop++) {
    // 1+2+3: validate host/protocol and PIN the IP at each hop (revalidate).
    const u = validatePublicUrl(currentUrl);
    const pinnedIp = await resolveSecureIp(u.hostname, deps.dns);

    // 4: fetch of ONE hop, with timeout, without following redirects.
    const resp = await deps.fetch(currentUrl, pinnedIp, policy.timeoutMs);

    if (resp.status >= 300 && resp.status < 400) {
      if (!resp.location) {
        throw new ShopeeError("ssrf_blocked", `3xx sem Location em ${currentUrl}`);
      }
      // resolve a relative Location against the current URL; revalidate next loop.
      currentUrl = new URL(resp.location, currentUrl).toString();
      continue;
    }

    if (resp.status !== 200 || !resp.body) {
      throw new ShopeeError("ssrf_blocked", `status ${resp.status} ao buscar imagem`);
    }

    // content-type
    const ct = (resp.contentType ?? "").toLowerCase();
    if (!ct.startsWith("image/")) {
      throw new ShopeeError("ssrf_blocked", `content-type não-imagem: "${ct}"`);
    }
    // 4: byte limit
    if (resp.body.length > policy.maxBytes) {
      throw new ShopeeError("ssrf_blocked", `imagem ${resp.body.length}B > teto ${policy.maxBytes}B`);
    }
    // 5: dimension before the decode + aspect
    const dims = readDimensions(resp.body);
    if (!dims) {
      throw new ShopeeError("ssrf_blocked", "não foi possível ler as dimensões da imagem");
    }
    validateDimensions(dims, policy);

    // re-encode JPEG (// VALIDAR-E2E: sharp actually re-encodes in prod).
    return {
      bytes: resp.body.length,
      width: dims.width,
      height: dims.height,
      contentType: ct,
      jpeg: resp.body,
    };
  }

  throw new ShopeeError("ssrf_blocked", `excedeu teto de ${policy.maxRedirects} redirects`);
}
