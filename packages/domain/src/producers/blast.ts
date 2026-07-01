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

import { withAccount } from "@divulga/db";
import type { Job } from "@divulga/contracts";

import {
  insertBlastRecord,
  insertBlastGroup,
  eligibleBlastGroups,
} from "../blast/service.js";
import { blastJobId } from "./ids.js";
import { jobRow } from "./pipeline.js";
import type { QuickBlastInput, PipelineDeps } from "./types.js";

/** Quick-blast validation error (→ 400 in the API; nothing written). */
export class InvalidBlastError extends Error {
  constructor(reason: string) {
    super(`invalid quick blast: ${reason}`);
    this.name = "InvalidBlastError";
  }
}

/**
 * §3 — quick blast. Idempotent per `blastId`: replay/double-click reuses the same
 * job_ids (no-op). Returns how many groups became a new job just now (`accepted`)
 * and which requested groups were dropped as un-dispatchable (`skipped`).
 *
 * ELIGIBILITY: only groups the claimer can ever send to (state active, membership
 * active, enabled) get a job. An ineligible group's job would sit `pending`
 * forever (reserveBlast JOINs sqlGroupEligible), poisoning the quorum so the blast
 * never leaves `sending`. Filtering here keeps `m` (total) reachable. All groups
 * ineligible → InvalidBlastError (nothing written).
 */
export async function blastQuick(
  deps: PipelineDeps,
  e: QuickBlastInput,
): Promise<{ accepted: number; skipped: string[] }> {
  const now = (deps.now ?? (() => new Date()))();

  // 1. Validation. Non-empty message (or media) and non-empty groups.
  const hasContent = e.message.trim().length > 0 || e.media !== undefined;
  if (!hasContent) {
    throw new InvalidBlastError("empty message and no media");
  }
  if (e.groups.length === 0) {
    throw new InvalidBlastError("no group selected");
  }

  let accepted = 0;
  let skipped: string[] = [];

  await withAccount(
    e.accountId,
    async (tx) => {
      // 2. ELIGIBILITY — drop groups the claimer would never dispatch (BlastStore
      //    owns the group-eligibility read). None eligible → nothing written.
      const eligible = await eligibleBlastGroups(tx, e.accountId, e.groups);
      skipped = e.groups.filter((g) => !eligible.has(g));
      if (eligible.size === 0) {
        throw new InvalidBlastError("no eligible group");
      }

      // 3. BATCH idempotency (single writer via the BlastStore seam). Replay →
      //    skipDuplicates no-op; proceeds anyway.
      await insertBlastRecord(tx, {
        blastId: e.blastId,
        accountId: e.accountId,
        message: e.message,
        now,
      });

      // 4. Fan-out over the ELIGIBLE groups — no cooldown reservation (FREE-PASS).
      for (const groupId of e.groups) {
        if (!eligible.has(groupId)) continue;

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

        await insertBlastGroup(tx, e.blastId, groupId);
        const insJob = await tx.job.createMany({
          data: [jobRow(envelope, now)],
          skipDuplicates: true,
        });

        if (insJob.count > 0) accepted++;
      }
    },
    deps.db,
  );

  return { accepted, skipped };
}
