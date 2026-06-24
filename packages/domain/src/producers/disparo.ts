// PRODUCERS §3 — DISPARO RÁPIDO (passagem-livre).
//
// Rota 2: mensagem CRUA (web) + grupos ad-hoc. Sem produto, sem montagem, sem
// cooldown, sem agenda. Mesma fila/chips.
//
// Garantias:
//  - SEM reserva_cooldown, SEM politica_disparo → o pedido NASCE `elegivel` na
//    fila (gatingInicial: `if (!pol) return { sub_estado: 'elegivel' }`).
//  - rate_key DISJUNTO (`rapido:<disparoId>`) → não serializa junto de campanha.
//  - id_pedido determinístico por (conta × rota × disparo_id × grupo) ⇒
//    double-click do mesmo disparoId é no-op (skipDuplicates + tombstone-check
//    no `depositar`).

import { Prisma } from "@divulga/db";
import { withConta } from "@divulga/db";
import type { Pedido } from "@divulga/contracts";

import { idPedidoDisparo } from "./ids.js";
import { pedidoRow } from "./pipeline.js";
import type { DisparoRapidoEntrada, PipelineDeps } from "./tipos.js";

/** Erro de validação do disparo rápido (→ 400 na API; nada gravado). */
export class DisparoInvalidoError extends Error {
  constructor(motivo: string) {
    super(`disparo rápido inválido: ${motivo}`);
    this.name = "DisparoInvalidoError";
  }
}

/**
 * §3 — dispara rápido. Idempotente por `disparoId`: replay/double-click reusa os
 * mesmos id_pedido (no-op). Retorna quantos grupos viraram pedido novo agora.
 */
export async function dispararRapido(
  deps: PipelineDeps,
  e: DisparoRapidoEntrada,
): Promise<{ aceitos: number }> {
  const agora = (deps.now ?? (() => new Date()))();

  // 1. Validação. Mensagem não-vazia (ou mídia) e grupos não-vazio.
  const temConteudo = e.mensagem.trim().length > 0 || e.midia !== undefined;
  if (!temConteudo) {
    throw new DisparoInvalidoError("mensagem vazia e sem mídia");
  }
  if (e.grupos.length === 0) {
    throw new DisparoInvalidoError("nenhum grupo selecionado");
  }

  let aceitos = 0;

  await withConta(
    e.contaId,
    async (tx) => {
      // 2. Idempotência do LOTE. Replay → skipDuplicates no-op; segue mesmo assim.
      await tx.disparo.createMany({
        data: [
          {
            disparoId: e.disparoId,
            contaId: e.contaId,
            mensagem: e.mensagem,
            statusAgregado: "enviando",
            criadoEm: agora,
          },
        ],
        skipDuplicates: true,
      });

      // 3. Fan-out — sem reserva de cooldown (PASSAGEM-LIVRE).
      for (const grupoId of e.grupos) {
        const idPedido = idPedidoDisparo({
          contaId: e.contaId,
          disparoId: e.disparoId,
          grupoId,
        });

        const post: Pedido["post"] = e.midia
          ? { tipo: "midia", texto: e.mensagem, midia: e.midia }
          : { tipo: "card", texto: e.mensagem }; // raw, sem prévia/montagem

        const envelope: Pedido = {
          id_pedido: idPedido,
          conta_id: e.contaId as Pedido["conta_id"],
          grupo_id: grupoId as Pedido["grupo_id"],
          origem: { tipo: "disparo_rapido", disparo_id: e.disparoId as never },
          batch_id: e.disparoId as string as Pedido["batch_id"],
          rate_key: `rapido:${e.disparoId}` as Pedido["rate_key"], // DISJUNTO
          post,
          // SEM template_version, SEM politica_disparo → nasce elegivel na fila.
        };

        await tx.disparoGrupo.createMany({
          data: [{ disparoId: e.disparoId, grupoId }],
          skipDuplicates: true,
        });
        const insPedido = await tx.pedido.createMany({
          data: [pedidoRow(envelope, agora)],
          skipDuplicates: true,
        });
        await tx.outbox.createMany({
          data: [
            {
              contaId: e.contaId,
              idPedido,
              payload: envelope as unknown as Prisma.InputJsonValue,
              entregueAFila: false,
            },
          ],
          skipDuplicates: true,
        });

        if (insPedido.count > 0) aceitos++;
      }
    },
    deps.db,
  );

  return { aceitos };
}
