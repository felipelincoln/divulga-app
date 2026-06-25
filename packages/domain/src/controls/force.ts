// CONTROLS §1 — FORCE SEND. controles.md §"Forçar envio" / campanha.md §Forçar.
//
// EXPLICIT and AUDITED override, per link: forces the blast of a (product ×
// group) that the campaign's cooldown/dedup would block. The action LIVES in the
// campaign (which is what dedups): Controls asks the campaign to skip the cooldown
// check and emit a job with the force discriminator (`forced_seq`) in the job_id.
//
// Locked guarantees:
//  - DISTINCT id: forced_seq in the job_id ⇒ escapes the normal attempt-reservation
//    and goes out as a fresh send (forcedJobId != campaignJobId of the same cycle).
//  - NO DOUBLING: forced_seq = hash(idempotency_key) ⇒ a double-click on the same
//    Force reuses the same job_id; the queue does an idempotent upsert. The
//    force_action audit is unique per (account × idempotency_key) ⇒ replay = no-op.
//  - BLOCK on original in flight: if there's an ORIGINAL job (forced_seq='') still
//    NON-TERMINAL for (product × group × cycle), the force is refused ("a send is
//    already on the way") — avoids two near-simultaneous deliveries.
//  - CAMPAIGN ONLY: the quick blast has no cooldown/dedup to bypass — Force does
//    not apply to it (there's no force route in the blast).
//  - Own reservation: the forced job writes its cooldown_reservation with the
//    discriminator (forced_seq != ''), which coexists with the normal reservation
//    without colliding. Confirming/reopening that reservation on DELIVERY is the
//    campaign's feedback handler (same rule as the normal cycle) — out of scope
//    for Controls.
//
// Everything (forced-reservation + job + outbox + force_action) in a SINGLE TX per
// group: never a phantom reservation nor an audit-without-job; the relay (§4)
// deposits to the queue.

import { Prisma, withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Job } from "@divulga/contracts";

import { cooldownCycle } from "../producers/ids.js";
import { jobRow } from "../producers/pipeline.js";
import { firstWindowOpen } from "../producers/schedule.js";
import { deriveForcedSeq, forcedJobId } from "./ids.js";

export interface ForceDeps {
  db: PrismaClient;
  /** Injectable clock (deterministic tests). Default = new Date(). */
  now?: () => Date;
}

/**
 * Input to the Force action — a specific (canonical product × group) of a
 * campaign, already resolved with the post built by the caller (Controls neither
 * builds nor resolves: it ACTS). The `post` is the already-rendered typed envelope.
 */
export interface ForceInput {
  accountId: string;
  campaignId: string;
  /** Forced raw link (audit). */
  rawLink: string;
  canonicalProductId: string;
  groupId: string;
  /** Idempotency-key of the force ACTION (from the client). Derives the forced_seq. */
  idempotencyKey: string;
  /** Who forced it (audit). */
  who: string;
  /** Already-built post (typed envelope). */
  post: Job["post"];
  /** The job's rate_key (campaign: = group). */
  rateKey: string;
  /** The campaign's blast policy (absent = free-pass). */
  blastPolicy?: Job["blast_policy"];
  /**
   * Account IANA timezone — the campaign window/days are evaluated in THIS tz to
   * compute the forced job's `available_at` (a forced send RESPECTS the window).
   * Default `America/Sao_Paulo`. Ignored when there is no `blastPolicy` (free-pass).
   */
  timezone?: string;
  /** Duration of the active cooldown (to derive the cycle). Default 12h. */
  cooldownDurationMs?: number;
}

export type ForceResult =
  | {
      result: "forced";
      jobId: string;
      forcedSeq: string;
      /** true if the action already existed (double-click) — job reused, no doubling. */
      alreadyExisted: boolean;
    }
  | {
      result: "blocked";
      reason: "original_in_flight";
    };

const DEFAULT_COOLDOWN_MS = 43_200_000; // 12h

/** NON-terminal job states (original "still alive"). */
const NON_TERMINAL_STATES = ["pending"] as const;

/**
 * Forces the send of a (product × group). Atomic and idempotent per
 * idempotency_key. Returns `blocked` if a non-terminal original is in flight.
 */
export async function force(
  deps: ForceDeps,
  e: ForceInput,
): Promise<ForceResult> {
  const now = (deps.now ?? (() => new Date()))();
  const durationMs = e.cooldownDurationMs ?? DEFAULT_COOLDOWN_MS;
  const cycle = cooldownCycle(now.getTime(), durationMs);
  const forcedSeq = deriveForcedSeq(e.idempotencyKey);
  const jobId = forcedJobId({
    accountId: e.accountId,
    canonicalProductId: e.canonicalProductId,
    groupId: e.groupId,
    cycle,
    forcedSeq,
  });

  return withAccount(
    e.accountId,
    async (tx) => {
      // (0) ACTION IDEMPOTENCY: if this idempotency_key already produced a
      //     force_action, the job was already emitted — return the same id, no doubling.
      const alreadyForced = await tx.forceAction.findUnique({
        where: {
          accountId_idempotencyKey: {
            accountId: e.accountId,
            idempotencyKey: e.idempotencyKey,
          },
        },
        select: { forcedSeq: true },
      });
      if (alreadyForced) {
        return {
          result: "forced" as const,
          jobId,
          forcedSeq: alreadyForced.forcedSeq,
          alreadyExisted: true,
        };
      }

      // (1) BLOCK on original in flight: is there an ORIGINAL job (forced_seq='')
      //     still NON-terminal for (product × group × cycle)? The normal reservation
      //     holds the original's job_id; we check that job's state.
      const originalReservation = await tx.cooldownReservation.findUnique({
        where: {
          accountId_canonicalProductId_groupId_cooldownCycle_forcedSeq: {
            accountId: e.accountId,
            canonicalProductId: e.canonicalProductId,
            groupId: e.groupId,
            cooldownCycle: cycle,
            forcedSeq: "",
          },
        },
        select: { jobId: true },
      });
      if (originalReservation) {
        const original = await tx.job.findUnique({
          where: { jobId: originalReservation.jobId },
          select: { state: true },
        });
        if (
          original &&
          (NON_TERMINAL_STATES as readonly string[]).includes(original.state)
        ) {
          return { result: "blocked" as const, reason: "original_in_flight" as const };
        }
      }

      // (2) Own FORCED-RESERVATION — INSERT ON CONFLICT DO NOTHING with the
      //     discriminator (forced_seq != ''). Coexists with the normal reservation.
      await tx.$executeRaw`
        INSERT INTO reservation_cooldown
          (account_id, canonical_product_id, group_id, cooldown_cycle, forced_seq,
           job_id, state, created_at, updated_at)
        VALUES (${e.accountId}, ${e.canonicalProductId}, ${e.groupId},
                ${cycle}, ${forcedSeq}, ${jobId},
                'attempt'::"CooldownReservationState", ${now}, ${now})
        ON CONFLICT (account_id, canonical_product_id, group_id, cooldown_cycle, forced_seq)
        DO NOTHING
      `;

      // (3) JOB + OUTBOX in the SAME TX (idempotent per job_id).
      const envelope: Job = {
        job_id: jobId,
        account_id: e.accountId as Job["account_id"],
        group_id: e.groupId as Job["group_id"],
        source: { type: "campaign", campaign_id: e.campaignId as never },
        batch_id: e.campaignId as Job["batch_id"],
        rate_key: e.rateKey as Job["rate_key"],
        post: e.post,
        ...(e.blastPolicy ? { blast_policy: e.blastPolicy } : {}),
      };
      // WINDOW-RESPECTING FORCE (Bug 3): the redesigned `tickGating` no longer
      // windows anything (it only promotes available_at <= now), so a forced job
      // born `eligible` at e.g. 02:00 would fire IMMEDIATELY, outside the campaign
      // window. We compute the round's `available_at` = the first window open
      // (now if already inside the window, else the next open) and pass it into
      // jobRow → the force fires now when in-window, else holds to the next open.
      // No blastPolicy (free-pass / quick-blast has no force route) → unchanged now.
      const availableAt = e.blastPolicy
        ? firstWindowOpen(
            now,
            e.blastPolicy.window,
            e.blastPolicy.week_days,
            e.timezone ?? "America/Sao_Paulo",
          )
        : now;
      await tx.job.createMany({
        data: [jobRow(envelope, now, availableAt)],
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

      // (4) force_action AUDIT — unique per (account × idempotency_key). It's the
      //     durable idempotency barrier: check (0) reads it on the way back.
      await tx.forceAction.create({
        data: {
          accountId: e.accountId,
          campaignId: e.campaignId,
          rawLink: e.rawLink,
          canonicalProductId: e.canonicalProductId,
          groupId: e.groupId,
          idempotencyKey: e.idempotencyKey,
          forcedSeq,
          who: e.who,
          when: now,
          createdAt: now,
        },
      });

      return {
        result: "forced" as const,
        jobId,
        forcedSeq,
        alreadyExisted: false,
      };
    },
    deps.db,
  );
}
