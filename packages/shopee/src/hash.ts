// Hash do link cru — chave de cache estável de resolucao_cache.
//
// O link cru colado no grupo de entrada vira a chave de cache por conta. Hash
// pra (a) não guardar a URL crua repetida e (b) ter uma chave de tamanho fixo.

import { createHash } from "node:crypto";

/** SHA-256 hex do link cru (normalizado: trim). Chave de resolucao_cache. */
export function hashLinkCru(linkCru: string): string {
  return createHash("sha256").update(linkCru.trim(), "utf8").digest("hex");
}
