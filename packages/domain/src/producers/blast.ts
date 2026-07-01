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
 * §3 — quick blast. The DB effect is idempotent per `blastId`: the deterministic
 * job_id + skipDuplicates keep job/blast_group 1:1 on replay/double-click. The
 * returned tallies are recomputed from LIVE group eligibility on each call, so
 * `accepted`/`skipped` can differ across retries of the SAME blastId only if a
 * group's eligibility flips between them (the persisted rows stay consistent).
 *
 * ELIGIBILITY: only groups the claimer can ever send to on STATE grounds (state
 * active, membership active, enabled) get a job — the same predicate reserveBlast
 * JOINs (sqlGroupEligible). Filtering here removes the group-STATE class of
 * un-claimable jobs (which would otherwise sit `pending` forever and stick the
 * batch on `sending`). It does NOT cover the COVERAGE class: an eligible group
 * with no chip covering it stays pending until coverage/cancellation — the same
 * honest-quorum behavior as campaigns (blast-terminal.ts). All groups ineligible
 * → InvalidBlastError (nothing written).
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
