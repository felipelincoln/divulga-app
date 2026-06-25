// PRODUCERS §3 — QUICK BLAST (free-pass).
//
// Route 2: RAW message (web) + ad-hoc groups. No product, no assembly, no
// cooldown, no schedule. Same queue/chips.
//
// Guarantees:
//  - NO cooldown_reservation, NO blast_policy → the job is BORN `eligible` in the
//    queue (gatingInicial: `if (!pol) return { sub_estado: 'elegivel' }`).
//  - DISJOINT rate_key (`rapido:<blastId>`) → doesn't serialize alongside campaigns.
//  - deterministic job_id per (account × route × blast_id × group) ⇒ a double-click
//    of the same blastId is a no-op (skipDuplicates + tombstone-check in `depositar`).

import { Prisma } from "@divulga/db";
import { withAccount } from "@divulga/db";
import type { Job } from "@divulga/contracts";

import { blastJobId } from "./ids.js";
import { jobRow } from "./pipeline.js";
import type { QuickBlastInput, PipelineDeps } from "./types.js";

/** Quick-blast validation error (→ 400 in the API; nothing written). */
export class InvalidBlastError extends Error {
  constructor(reason: string) {
    super(`disparo rápido inválido: ${reason}`);
    this.name = "DisparoInvalidoError";
  }
}

/**
 * §3 — quick blast. Idempotent per `blastId`: replay/double-click reuses the same
 * job_ids (no-op). Returns how many groups became a new job just now.
 */
export async function blastQuick(
  deps: PipelineDeps,
  e: QuickBlastInput,
): Promise<{ accepted: number }> {
  const now = (deps.now ?? (() => new Date()))();

  // 1. Validation. Non-empty message (or media) and non-empty groups.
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
      // 2. BATCH idempotency. Replay → skipDuplicates no-op; proceeds anyway.
      await tx.blast.createMany({
        data: [
          {
            blastId: e.blastId,
            accountId: e.accountId,
            message: e.message,
            aggregateStatus: "sending",
            createdAt: now,
          },
        ],
        skipDuplicates: true,
      });

      // 3. Fan-out — no cooldown reservation (FREE-PASS).
      for (const groupId of e.groups) {
        const jobId = blastJobId({
          accountId: e.accountId,
          blastId: e.blastId,
          groupId,
        });

        const post: Job["post"] = e.media
          ? { type: "media", text: e.message, media: e.media }
          : { type: "card", text: e.message }; // raw, no preview/assembly

        const envelope: Job = {
          job_id: jobId,
          account_id: e.accountId as Job["account_id"],
          group_id: groupId as Job["group_id"],
          source: { type: "quick_blast", blast_id: e.blastId as never },
          batch_id: e.blastId as string as Job["batch_id"],
          rate_key: `rapido:${e.blastId}` as Job["rate_key"], // DISJOINT
          post,
          // NO template_version, NO blast_policy → born eligible in the queue.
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
