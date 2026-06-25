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

import type { VariableLib } from "./types.js";

const NAMESPACE = "divulga:variavel:";

/** Hash → inteiro não-negativo de 32 bits (estável, determinístico). */
function hash32(s: string): number {
  const h = createHash("sha256").update(s).digest();
  // 4 primeiros bytes, big-endian, sem sinal.
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}

/** Sorteia 1 valor da variável de forma determinística por id_pedido. */
export function drawValue(
  slug: string,
  values: readonly string[],
  jobId: string,
): string {
  if (values.length === 0) return ""; // lista vazia → vazio, nunca falha
  const idx = hash32(`${NAMESPACE}${slug}:${jobId}`) % values.length;
  return values[idx]!;
}

/**
 * Resolve TODA a biblioteca de variáveis p/ este pedido → mapa slug→valor.
 * Slugs duplicados: o primeiro vence (a camada de cima garante unicidade por
 * conta, mas defendemos contra entrada repetida).
 */
export function resolveVariables(
  variables: readonly VariableLib[],
  jobId: string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const v of variables) {
    if (map.has(v.slug)) continue;
    map.set(v.slug, drawValue(v.slug, v.values, jobId));
  }
  return map;
}
