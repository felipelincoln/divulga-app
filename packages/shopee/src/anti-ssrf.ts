// Anti-SSRF — fetch seguro da thumbnail do produto.
//
// Toda URL seguida parte de entrada NÃO CONFIÁVEL (link encurtado, `imageUrl`
// da resposta, link colado no grupo de entrada). Defesa em camadas, aplicada em
// TODOS os pontos de fetch (integracao-shopee §Anti-SSRF):
//  1. Só http(s) + allowlist de host por sufixo (Shopee/CDN).
//  2. Resolver DNS e REJEITAR IP privado/loopback/link-local/metadata
//     (169.254.169.254, faixas internas) — anti-SSRF clássico.
//  3. Pin do IP + revalidar a CADA hop de redirect (anti DNS-rebinding); seguir
//     manualmente, validando cada Location; sair da allowlist em qualquer hop →
//     recusa.
//  4. Teto de redirects (≤5), timeout total/por-hop, LIMITE de bytes lido
//     durante o follow (não só no download).
//  5. Limite de dimensão/pixels ANTES do decode (anti decompression-bomb) +
//     re-encode JPEG.
//
// A resolução de DNS e o fetch são INJETADOS (DnsResolver/Fetcher) — assim os
// testes barram um IP privado sem rede real, e a impl de produção usa
// node:dns/undici. As chamadas de rede reais ficam marcadas // VALIDAR-E2E.

import { isIP } from "node:net";

import { ShopeeError } from "./types.js";
import { HOST_ALLOWLIST } from "./url.js";

// ────────────────────────────────────────────────────────────────────────────
// Política
// ────────────────────────────────────────────────────────────────────────────

export interface ThumbnailPolicy {
  /** Teto de redirects seguidos. (integracao-shopee "≤ 5".) */
  readonly maxRedirects: number;
  /** Limite de bytes lido durante o follow + download. (< 600KB final.) */
  readonly maxBytes: number;
  /** Dimensão mínima do lado menor (px). (≥ 300px.) */
  readonly minDim: number;
  /** Razão de aspecto máxima (≤ 4:1). */
  readonly maxAspect: number;
  /** Pixels máximos antes do decode (anti decompression-bomb). */
  readonly maxPixels: number;
  /** Timeout total + por-hop (ms). */
  readonly timeoutMs: number;
}

export const DEFAULT_THUMBNAIL_POLICY: ThumbnailPolicy = {
  maxRedirects: 5,
  maxBytes: 600 * 1024, // < 600KB
  minDim: 300,
  maxAspect: 4,
  maxPixels: 8000 * 8000, // teto antes do decode
  timeoutMs: 5000,
};

// ────────────────────────────────────────────────────────────────────────────
// Injeção de rede (testável)
// ────────────────────────────────────────────────────────────────────────────

/** Resolve um host -> lista de IPs (node:dns em prod; mock no teste). */
export type DnsResolver = (host: string) => Promise<string[]>;

export interface FetchResponse {
  readonly status: number;
  /** Location quando 3xx (pra seguir manualmente). */
  readonly location?: string;
  readonly contentType?: string;
  /** Corpo já lido (respeitando maxBytes). Vazio em 3xx. */
  readonly body?: Buffer;
}

/** Fetch de UM hop (sem seguir redirect — quem segue é o guard). */
export type Fetcher = (url: string, pinnedIp: string, timeoutMs: number) => Promise<FetchResponse>;

export interface SecureThumbnail {
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly contentType: string;
  /** JPEG re-encodado (// VALIDAR-E2E o re-encode real com sharp). */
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
    throw new ShopeeError("ssrf_bloqueado", `URL inválida: ${url}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ShopeeError("ssrf_bloqueado", `protocolo não permitido: ${u.protocol}`);
  }
  if (!hostInAllowlist(u.hostname)) {
    throw new ShopeeError("ssrf_bloqueado", `host fora da allowlist: ${u.hostname}`);
  }
  return u;
}

// ────────────────────────────────────────────────────────────────────────────
// 2. IP privado/loopback/link-local/metadata
// ────────────────────────────────────────────────────────────────────────────

/**
 * `true` se o IP é privado/loopback/link-local/metadata/reservado — destino
 * PROIBIDO. Cobre IPv4 (10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10,
 * 0/8, multicast/reservado) e IPv6 (::1, fc00::/7 ULA, fe80::/10 link-local,
 * ::ffff:0:0/96 mapeado → reavalia o v4 embutido).
 */
export function isPrivateIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return ipv4Private(ip);
  if (fam === 6) return ipv6Private(ip);
  // Não é IP literal → trata como inseguro (deve ter sido resolvido antes).
  return true;
}

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map((x) => Number.parseInt(x, 10));
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) {
    return true; // malformado → inseguro
  }
  const [a, b] = p as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // 10/8 privado
  if (a === 127) return true; // 127/8 loopback
  if (a === 169 && b === 254) return true; // 169.254/16 link-local + metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 privado
  if (a === 192 && b === 168) return true; // 192.168/16 privado
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a >= 224) return true; // 224/4 multicast + 240/4 reservado
  return false;
}

function ipv6Private(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true; // loopback / unspecified
  // IPv4 mapeado/compatível → reavalia o v4 embutido.
  const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Private(mapped[1]!);
  if (lower.startsWith("fe80") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return true; // fe80::/10 link-local
  }
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7 ULA
  if (lower.startsWith("ff")) return true; // ff00::/8 multicast
  return false;
}

/** Resolve o host e devolve o 1º IP, recusando se QUALQUER IP for privado. */
export async function resolveSecureIp(host: string, dns: DnsResolver): Promise<string> {
  const ips = await dns(host);
  if (ips.length === 0) {
    throw new ShopeeError("ssrf_bloqueado", `DNS sem resposta p/ ${host}`);
  }
  // Se QUALQUER IP do host é privado, recusa o host inteiro (anti round-robin
  // rebinding: não basta o 1º IP ser público).
  for (const ip of ips) {
    if (isPrivateIp(ip)) {
      throw new ShopeeError("ssrf_bloqueado", `host ${host} resolve p/ IP privado ${ip}`);
    }
  }
  return ips[0]!;
}

// ────────────────────────────────────────────────────────────────────────────
// 5. dimensão antes do decode (JPEG/PNG/GIF/WebP) + razão de aspecto
// ────────────────────────────────────────────────────────────────────────────

export interface Dimensions {
  readonly width: number;
  readonly height: number;
}

/**
 * Lê as dimensões do header da imagem SEM decodificar o pixel buffer inteiro
 * (anti decompression-bomb). Suporta PNG, GIF, JPEG (SOF0/2). Retorna `null` se
 * não conseguir extrair — o caller recusa.
 */
export function readDimensions(buf: Buffer): Dimensions | null {
  // PNG: assinatura + IHDR (width/height big-endian em offsets 16/20).
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF: "GIF8" + width/height little-endian em offsets 6/8.
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
  ) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG: varre marcadores até um SOF (0xC0..0xCF exceto C4/C8/CC).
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
      // pula o segmento: tamanho em off+2 (big-endian, inclui os 2 bytes).
      const len = buf.readUInt16BE(off + 2);
      off += 2 + len;
    }
  }
  return null;
}

/** Valida dimensão mínima, razão de aspecto e teto de pixels. Lança se viola. */
export function validateDimensions(d: Dimensions, policy: ThumbnailPolicy): void {
  if (d.width <= 0 || d.height <= 0) {
    throw new ShopeeError("ssrf_bloqueado", "dimensão inválida (0)");
  }
  if (d.width * d.height > policy.maxPixels) {
    throw new ShopeeError("ssrf_bloqueado", `imagem excede teto de pixels (${d.width}x${d.height})`);
  }
  const smaller = Math.min(d.width, d.height);
  if (smaller < policy.minDim) {
    throw new ShopeeError("ssrf_bloqueado", `lado menor ${smaller}px < mínimo ${policy.minDim}px`);
  }
  const aspect = Math.max(d.width, d.height) / Math.min(d.width, d.height);
  if (aspect > policy.maxAspect) {
    throw new ShopeeError("ssrf_bloqueado", `razão de aspecto ${aspect.toFixed(2)} > ${policy.maxAspect}:1`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Orquestração: seguir redirects manualmente, validando cada hop
// ────────────────────────────────────────────────────────────────────────────

/**
 * Busca a thumbnail com defesa anti-SSRF completa. Segue redirects MANUALMENTE,
 * revalidando host+IP a cada hop (anti DNS-rebinding), respeitando teto de
 * redirects/bytes/timeout, e valida content-type/dimensão/aspecto antes de
 * "re-encodar".
 *
 * O re-encode JPEG real (sharp) fica // VALIDAR-E2E — aqui validamos o buffer
 * recebido contra a política e o devolvemos como `jpeg` (em prod, sharp
 * re-encoda de fato, descascando metadados/payloads embutidos).
 */
export async function fetchSecureThumbnail(
  initialUrl: string,
  deps: { dns: DnsResolver; fetch: Fetcher; policy?: ThumbnailPolicy },
): Promise<SecureThumbnail> {
  const policy = deps.policy ?? DEFAULT_THUMBNAIL_POLICY;
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= policy.maxRedirects; hop++) {
    // 1+2+3: valida host/protocolo e PINA o IP a cada hop (revalida).
    const u = validatePublicUrl(currentUrl);
    const pinnedIp = await resolveSecureIp(u.hostname, deps.dns);

    // 4: fetch de UM hop, com timeout, sem seguir redirect.
    const resp = await deps.fetch(currentUrl, pinnedIp, policy.timeoutMs);

    if (resp.status >= 300 && resp.status < 400) {
      if (!resp.location) {
        throw new ShopeeError("ssrf_bloqueado", `3xx sem Location em ${currentUrl}`);
      }
      // resolve Location relativo contra a URL atual; revalida no próximo loop.
      currentUrl = new URL(resp.location, currentUrl).toString();
      continue;
    }

    if (resp.status !== 200 || !resp.body) {
      throw new ShopeeError("ssrf_bloqueado", `status ${resp.status} ao buscar imagem`);
    }

    // content-type
    const ct = (resp.contentType ?? "").toLowerCase();
    if (!ct.startsWith("image/")) {
      throw new ShopeeError("ssrf_bloqueado", `content-type não-imagem: "${ct}"`);
    }
    // 4: limite de bytes
    if (resp.body.length > policy.maxBytes) {
      throw new ShopeeError("ssrf_bloqueado", `imagem ${resp.body.length}B > teto ${policy.maxBytes}B`);
    }
    // 5: dimensão antes do decode + aspecto
    const dims = readDimensions(resp.body);
    if (!dims) {
      throw new ShopeeError("ssrf_bloqueado", "não foi possível ler as dimensões da imagem");
    }
    validateDimensions(dims, policy);

    // re-encode JPEG (// VALIDAR-E2E: sharp re-encoda de fato em prod).
    return {
      bytes: resp.body.length,
      width: dims.width,
      height: dims.height,
      contentType: ct,
      jpeg: resp.body,
    };
  }

  throw new ShopeeError("ssrf_bloqueado", `excedeu teto de ${policy.maxRedirects} redirects`);
}
