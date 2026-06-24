// Parsing/reconstrução de URL Shopee BR — par canônico (shopId, itemId).
//
// O link postado é SEMPRE reconstruído do par canônico (link limpo), NUNCA o
// `originUrl` colado — assim nenhum subId/afiliado de terceiro embutido no link
// de entrada vaza pro post. (integracao-shopee §Conversão.)
//
// Formatos BR confirmados (integracao-shopee §Confirmado):
//   - path:  /product/{shop}/{item}  ou  /user/{shop}/{item}
//   - slug:  ...-i.{shop}.{item}
//   - afiliado: /{username}/{shop}/{item}
//   - s.shopee.com.br/<code>  → ENCURTADO: exige seguir o redirect (anti-SSRF)
//     pra aterrissar no formato acima e extrair (shop, item).

import type { ParCanonico } from "./types.js";

/** Host base pra reconstruir o link limpo do produto. */
export const SHOPEE_HOST_BR = "shopee.com.br";

/**
 * Sufixos de host permitidos no fetch remoto (allowlist). Só estes (e só
 * http(s)) passam pelo anti-SSRF. (integracao-shopee §Anti-SSRF "Allowlist de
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

/** Hosts de link encurtado que exigem seguir o redirect pra resolver. */
export const HOSTS_ENCURTADOS: readonly string[] = ["s.shopee.com.br"];

/** Reconstrói o link LIMPO/genérico do produto a partir do par canônico. */
export function reconstruirLinkProduto(par: ParCanonico): string {
  return `https://${SHOPEE_HOST_BR}/product/${par.shopId.toString()}/${par.itemId.toString()}`;
}

/**
 * Tenta extrair o par canônico (shopId, itemId) de uma URL Shopee BR já no
 * formato longo. Retorna `null` se não casar nenhum formato conhecido (ex.:
 * link encurtado `s.shopee.com.br/<code>`, que precisa seguir redirect antes).
 */
export function extrairParCanonico(url: string): ParCanonico | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }

  // slug: ...-i.{shop}.{item}
  const slug = u.pathname.match(/-i\.(\d+)\.(\d+)(?:$|[/?#])/);
  if (slug) {
    return parDeStrings(slug[1]!, slug[2]!);
  }

  // path: /product/{shop}/{item} | /user/{shop}/{item} | /{username}/{shop}/{item}
  const segs = u.pathname.split("/").filter((s) => s.length > 0);
  if (segs.length >= 2) {
    const last = segs[segs.length - 1]!;
    const prev = segs[segs.length - 2]!;
    if (/^\d+$/.test(last) && /^\d+$/.test(prev)) {
      return parDeStrings(prev, last);
    }
  }

  return null;
}

function parDeStrings(shop: string, item: string): ParCanonico | null {
  try {
    const shopId = BigInt(shop);
    const itemId = BigInt(item);
    if (shopId <= 0n || itemId <= 0n) return null;
    return { shopId, itemId };
  } catch {
    return null;
  }
}

/** `true` se o link é de um host encurtado (precisa seguir redirect). */
export function ehEncurtado(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return HOSTS_ENCURTADOS.some((h) => host === h);
  } catch {
    return false;
  }
}
