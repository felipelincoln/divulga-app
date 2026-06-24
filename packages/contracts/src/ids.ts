// IDs e branding — chaves de identidade que viajam pelos contratos.
//
// Fonte de verdade: planejamento/01-data-model.md §"CHAVES DE IDEMPOTÊNCIA",
// arquitetura.md §"Contratos-chave".
//
// As ids são `string` em runtime (TS puro, zero I/O). Os tipos branded servem
// só de documentação/segurança de tipo na fronteira — não há validação de
// formato aqui (o producer é dono da regra de gênese determinística).

import { z } from "zod";

/** Marca um `string` como um id semântico distinto, sem custo em runtime. */
type Brand<T, B extends string> = T & { readonly __brand: B };

/**
 * `id_pedido` — DETERMINÍSTICO, gerado pelo producer conforme sua regra de
 * gênese (arquitetura.md). A fila o usa só como chave de idempotência (upsert)
 * e token de débito de saldo. Camada distinta do `messageId` do wire.
 *   - campanha:       hash(conta × origem=campanha × produto × grupo × ciclo)
 *   - disparo rápido: hash(conta × rota=rapido × disparo_id × grupo)
 *   - forçado:        + discriminador forcado_seq
 */
export type IdPedido = Brand<string, "IdPedido">;

/** `conta_id` — eixo multi-tenant; atravessa TODO contrato interno. */
export type ContaId = Brand<string, "ContaId">;

/** `grupo_id` — a raia da fila (unidade de ordenação). */
export type GrupoId = Brand<string, "GrupoId">;

/** `batch_id` — = `campanha_id` (campanha) OU `disparo_id` (disparo rápido). */
export type BatchId = Brand<string, "BatchId">;

/** `chip_id` — o número que despacha; pedido despachado fica preso a ele. */
export type ChipId = Brand<string, "ChipId">;

/**
 * `messageId` — id do wire WhatsApp (dedupe no grupo). DERIVADO
 * deterministicamente do `id_pedido`; retentativa do mesmo pedido reusa o
 * mesmo `messageId`. Mora nos chips (mapa id_pedido↔messageId↔batch_id).
 */
export type MessageId = Brand<string, "MessageId">;

/** JID WhatsApp do destino — grupo `@g.us` ou usuário. */
export type Jid = Brand<string, "Jid">;

/** `disparo_id` — idempotency-key do disparo rápido, gerada no cliente. */
export type DisparoId = Brand<string, "DisparoId">;

/** `campanha_id` — id da campanha; = batch_id quando origem=campanha. */
export type CampanhaId = Brand<string, "CampanhaId">;

// Schemas Zod — string crua na fronteira; o `.brand()` casa com os tipos acima.
export const idPedidoSchema = z.string().min(1).brand<"IdPedido">();
export const contaIdSchema = z.string().min(1).brand<"ContaId">();
export const grupoIdSchema = z.string().min(1).brand<"GrupoId">();
export const batchIdSchema = z.string().min(1).brand<"BatchId">();
export const chipIdSchema = z.string().min(1).brand<"ChipId">();
export const messageIdSchema = z.string().min(1).brand<"MessageId">();
export const jidSchema = z.string().min(1).brand<"Jid">();
export const disparoIdSchema = z.string().min(1).brand<"DisparoId">();
export const campanhaIdSchema = z.string().min(1).brand<"CampanhaId">();
