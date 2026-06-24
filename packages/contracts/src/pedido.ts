// ENVELOPE DO PEDIDO — o contrato DONO da arquitetura.
//
// "Pedido de envio (producer → fila) — dono único do envelope (os outros docs
// referenciam esta lista, não reenumeram)." (arquitetura.md §Contratos-chave)
//
// A fila usa só o que precisa pra ordenar e liberar (id_pedido, grupo_id/raia,
// rate_key, batch_id, política); o resto viaja como CARGA OPACA. A `origem` é
// metadado opaco — só roteia o feedback terminal. (fila-de-envios.md §O que é)
//
// Fontes cruzadas: 01-data-model.md §7 (tabela pedido), 03-api §PAYLOADS-CHAVE.

import { z } from "zod";
import {
  batchIdSchema,
  contaIdSchema,
  grupoIdSchema,
  idPedidoSchema,
} from "./ids.js";
import { origemSchema } from "./origem.js";
import { politicaDisparoSchema, rateKeySchema } from "./politica.js";
import { postSchema } from "./post.js";
import { pedidoEstadoSchema, pedidoSubEstadoSchema } from "./enums.js";

/**
 * O envelope canônico depositado pelo producer na fila.
 *
 * Campos de IDENTIDADE/ROTEAMENTO (a fila enxerga):
 *  - id_pedido  : chave de idempotência (upsert) + token de débito de saldo.
 *                 Determinístico, gerado pelo producer.
 *  - conta_id   : eixo multi-tenant; filas/pools por conta.
 *  - grupo_id   : a RAIA (unidade de ordenação FIFO entre elegíveis).
 *  - origem     : {campanha|disparo_rapido} — OPACO; roteia só o feedback.
 *  - batch_id   : = campanha_id OU disparo_id (cancelamento/agregação em lote).
 *  - rate_key   : chave de ritmo (global por chave) p/ espaçar liberações.
 *
 * Campos de CARGA OPACA (a fila não interpreta):
 *  - post              : a mensagem renderizada (montagem).
 *  - template_version? : versão do template usado (rastreio do que foi enviado).
 *
 * Campo de GATING (opcional):
 *  - politica_disparo? : janela + dias + intervalo. Ausente = passagem-livre
 *                        (disparo rápido nasce disponível; cadência = piso do chip).
 */
export const pedidoSchema = z.object({
  id_pedido: idPedidoSchema,
  conta_id: contaIdSchema,
  grupo_id: grupoIdSchema,
  origem: origemSchema,
  batch_id: batchIdSchema,
  rate_key: rateKeySchema,
  post: postSchema,
  template_version: z.number().int().optional(),
  politica_disparo: politicaDisparoSchema.optional(),
});
export type Pedido = z.infer<typeof pedidoSchema>;

/**
 * Estado do pedido NA fila (não viaja no envelope do producer — é o estado que
 * a fila mantém). Modelado à parte do envelope: `pendente` é o guarda-chuva
 * cancelável; sub_estado refina o operacional; disponivel_em é o gating;
 * depositado_em dá a ordem FIFO entre elegíveis. (01-data-model.md §7)
 */
export const pedidoEstadoFilaSchema = z.object({
  id_pedido: idPedidoSchema,
  estado: pedidoEstadoSchema,
  // sub_estado só faz sentido enquanto estado=pendente.
  sub_estado: pedidoSubEstadoSchema.optional(),
  // quando vira elegível (gating de janela/intervalo por rate_key).
  disponivel_em: z.date().optional(),
  // ordem FIFO entre elegíveis da mesma raia.
  depositado_em: z.date(),
  // motivo do terminal (nack: falha definitiva; cancelado; etc.).
  terminal_motivo: z.string().optional(),
});
export type PedidoEstadoFila = z.infer<typeof pedidoEstadoFilaSchema>;

/**
 * Linha de OUTBOX (producer → fila, crash-safe, relay at-least-once).
 * Reserva + pedido + outbox gravados na MESMA transação Postgres; o relay
 * drena → BullMQ. id_pedido determinístico cobre o replay (upsert na fila).
 * (arquitetura.md §2 Outbox; 01-data-model.md §7 outbox)
 */
export const outboxItemSchema = z.object({
  id_pedido: idPedidoSchema,
  conta_id: contaIdSchema,
  payload: pedidoSchema,
  entregue_a_fila: z.boolean(),
  criado_em: z.date(),
});
export type OutboxItem = z.infer<typeof outboxItemSchema>;
