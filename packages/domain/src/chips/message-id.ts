// derivarMessageId — messageId determinístico = f(id_pedido). DESIGN §3.
//
// O messageId do wire (WAMessageKey.id) é DERIVADO do id_pedido de forma estável:
// a retentativa do MESMO pedido reusa o MESMO messageId → o WhatsApp deduplica no
// grupo (fecha o bug-door #2: crash entre send e ack não duplica a mensagem).
//
// SUPOSIÇÃO (até validar no e2e): o comprimento/charset que o Baileys aceita em
// sendMessage(jid, content, { messageId }) e que sobrevive ao dedup do servidor
// NÃO está validado. Usamos SHA-256(id_pedido) → primeiros 16 bytes → HEX
// UPPERCASE (32 chars), formato estável e seguro. Se o Baileys exigir um formato
// específico (ex. estilo `3EB0...`), ajustar o encoder MANTENDO o determinismo.

import { createHash } from "node:crypto";

import type { MessageId } from "@divulga/contracts";
// Sabor de id que os objetos da fila carregam (ver nota em @divulga/queue).
import type { IdPedido } from "@divulga/queue";

/** Namespacing p/ evitar colisão com outros usos de hash do id_pedido. */
const NAMESPACE = "divulga:msgid:";

/**
 * messageId determinístico e estável entre reenvios do mesmo pedido.
 * SHA-256(`divulga:msgid:<id_pedido>`) → 16 bytes → hex uppercase (32 chars).
 */
export function derivarMessageId(idPedido: IdPedido): MessageId {
  const h = createHash("sha256").update(`${NAMESPACE}${idPedido}`).digest("hex");
  return h.slice(0, 32).toUpperCase() as MessageId;
}
