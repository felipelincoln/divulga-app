// @divulga/domain — módulo CONTROLES. controles.md.
//
// As AÇÕES MANUAIS do usuário sobre o que já está em andamento, cada uma agindo
// na camada certa pelo CONTRATO (nunca por dentro de outra camada):
//
//  §1 FORÇAR  — manda divulgar um link que seria barrado pelo cooldown/dedup da
//     campanha. Override explícito e auditado, por (produto × grupo). id_pedido
//     com discriminador de força (forcado_seq = hash(idempotency_key)) ⇒ id novo,
//     distinto do pedido em cooldown. Bloqueado se há original não-terminal em
//     voo. Idempotente por idempotency_key (acao_forcar único). Só campanha.
//
//  §2 REVERTER — desfaz um lote inteiro por batch_id: Fila.cancelar p/ o que não
//     saiu (tombstone) + Transport.revoke p/ o já enviado + revogar-ao-confirmar
//     p/ o em voo. Idempotente por batch_id (lote_reverter único). Relatório
//     separa fora_da_janela de nao_acionavel.

export { forcar } from "./forcar.js";
export type { ForcarDeps, ForcarEntrada, ForcarResultado } from "./forcar.js";

export { derivarForcadoSeq, idPedidoForcado } from "./ids.js";

export { reverter, revogarAoConfirmar } from "./reverter.js";
export type {
  ReverterDeps,
  ReverterResultado,
  ItemRelatorio,
  DesfechoReverter,
} from "./reverter.js";
