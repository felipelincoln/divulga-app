// MONTAGEM §3 — biblioteca de variáveis + SORTEIO DETERMINÍSTICO. §Variáveis.
//
// Cada $slug tem N valores; UM é sorteado por post. O sorteio é uma função do
// id_pedido (mesmo id_pedido ⇒ mesmo valor — estável entre retentativas; ids
// diferentes ⇒ distribui). Lista vazia → resolve VAZIO (o sorteio nunca falha).
//
// Determinismo: hash(`divulga:variavel:<slug>:<id_pedido>`) → índice mod N.
// O slug entra no hash p/ que dois slugs distintos não sorteiem sempre o mesmo
// índice (descorrelaciona as variáveis entre si dentro de um mesmo pedido).

import { createHash } from "node:crypto";

import type { VariavelLib } from "./tipos.js";

const NAMESPACE = "divulga:variavel:";

/** Hash → inteiro não-negativo de 32 bits (estável, determinístico). */
function hash32(s: string): number {
  const h = createHash("sha256").update(s).digest();
  // 4 primeiros bytes, big-endian, sem sinal.
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}

/** Sorteia 1 valor da variável de forma determinística por id_pedido. */
export function sortearValor(
  slug: string,
  valores: readonly string[],
  idPedido: string,
): string {
  if (valores.length === 0) return ""; // lista vazia → vazio, nunca falha
  const idx = hash32(`${NAMESPACE}${slug}:${idPedido}`) % valores.length;
  return valores[idx]!;
}

/**
 * Resolve TODA a biblioteca de variáveis p/ este pedido → mapa slug→valor.
 * Slugs duplicados: o primeiro vence (a camada de cima garante unicidade por
 * conta, mas defendemos contra entrada repetida).
 */
export function resolverVariaveis(
  variaveis: readonly VariavelLib[],
  idPedido: string,
): Map<string, string> {
  const mapa = new Map<string, string>();
  for (const v of variaveis) {
    if (mapa.has(v.slug)) continue;
    mapa.set(v.slug, sortearValor(v.slug, v.valores, idPedido));
  }
  return mapa;
}
