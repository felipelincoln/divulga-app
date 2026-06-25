// @divulga/crypto — PSEUDONIMIZAÇÃO de identificadores p/ métricas.
//
// Transforma um identificador de pessoa (LID/JID do WhatsApp) num pseudônimo
// determinístico e IRREVERSÍVEL, p/ deduplicar membros (join/left/read) sem
// persistir PII crua (LGPD). Não é cifra (não há "decifrar") — é hash com chave.

import { createHmac } from "node:crypto";

/**
 * HMAC-SHA256(salt, valor) → 32 hex chars. O `salt` é SECRETO e POR CONTA:
 *  - secreto ⇒ não dá pra reverter por força bruta (o espaço de LIDs é pequeno);
 *  - por conta ⇒ a MESMA pessoa não é linkável entre contas diferentes.
 * 128 bits (32 hex) bastam p/ COUNT(DISTINCT) sem colisão prática.
 * Determinístico: o mesmo (salt, valor) sempre dá o mesmo hash → dedup funciona.
 */
export function hashPseudonimo(salt: string, valor: string): string {
  return createHmac("sha256", salt).update(valor, "utf8").digest("hex").slice(0, 32);
}
