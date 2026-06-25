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
import { withAccount } from "@divulga/db";
import type { Job } from "@divulga/contracts";

import { blastJobId } from "./ids.js";
import { jobRow } from "./pipeline.js";
import type { QuickBlastInput, PipelineDeps } from "./tipos.js";

/** Erro de validação do disparo rápido (→ 400 na API; nada gravado). */
export class InvalidBlastError extends Error {
  constructor(reason: string) {
    super(`disparo rápido inválido: ${reason}`);
    this.name = "DisparoInvalidoError";
  }
}

/**
 * §3 — dispara rápido. Idempotente por `disparoId`: replay/double-click reusa os
 * mesmos id_pedido (no-op). Retorna quantos grupos viraram pedido novo agora.
 */
export async function blastQuick(
  deps: PipelineDeps,
  e: QuickBlastInput,
): Promise<{ accepted: number }> {
  const now = (deps.now ?? (() => new Date()))();

  // 1. Validação. Mensagem não-vazia (ou mídia) e grupos não-vazio.
  const hasContent = e.message.trim().length > 0 || e.media !== undefined;
  if (!hasContent) {
    throw new InvalidBlastError("mensagem vazia e sem mídia");
  }
  if (e.groups.length === 0) {
    throw new InvalidBlastError("nenhum grupo selecionado");
  }

  let accepted = 0;

  await withAccount(
    e.accountId,
    async (tx) => {
      // 2. Idempotência do LOTE. Replay → skipDuplicates no-op; segue mesmo assim.
      await tx.blast.createMany({
        data: [
          {
            blastId: e.blastId,
            accountId: e.accountId,
            message: e.message,
            aggregateStatus: "enviando",
            createdAt: now,
          },
        ],
        skipDuplicates: true,
      });

      // 3. Fan-out — sem reserva de cooldown (PASSAGEM-LIVRE).
      for (const groupId of e.groups) {
        const jobId = blastJobId({
          accountId: e.accountId,
          blastId: e.blastId,
          groupId,
        });

        const post: Job["post"] = e.media
          ? { type: "midia", text: e.message, media: e.media }
          : { type: "card", text: e.message }; // raw, sem prévia/montagem

        const envelope: Job = {
          job_id: jobId,
          account_id: e.accountId as Job["conta_id"],
          group_id: groupId as Job["grupo_id"],
          source: { type: "disparo_rapido", blast_id: e.blastId as never },
          batch_id: e.blastId as string as Job["batch_id"],
          rate_key: `rapido:${e.blastId}` as Job["rate_key"], // DISJUNTO
          post,
          // SEM template_version, SEM politica_disparo → nasce elegivel na fila.
        };

        await tx.blastGroup.createMany({
          data: [{ blastId: e.blastId, groupId }],
          skipDuplicates: true,
        });
        const insJob = await tx.job.createMany({
          data: [jobRow(envelope, now)],
          skipDuplicates: true,
        });
        await tx.outbox.createMany({
          data: [
            {
              accountId: e.accountId,
              jobId,
              payload: envelope as unknown as Prisma.InputJsonValue,
              deliveredToQueue: false,
            },
          ],
          skipDuplicates: true,
        });

        if (insJob.count > 0) accepted++;
      }
    },
    deps.db,
  );

  return { accepted };
}
