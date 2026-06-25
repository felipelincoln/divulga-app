// COVERAGE SWEEP — closes campaign jobs with `no_coverage`. campanha.md / ingestao.md.
//
// The consumption model is PULL: the chip calls `queue.reserveNext({ coveredGroups })`
// and only pulls jobs from the groups it covers. A CAMPAIGN job in a group without a
// curated chip is claimable but NOBODY covers it — it would stay pending forever.
// Without this sweep that orphan job is DEAD state and:
//   - the `emit('group_discovered')` gate (which queries terminal_reason='no_coverage')
//     never passes → the notification never fires;
//   - the link-status would stall on an eternal ⌛ (the terminal never arrives for
//     that group).
//
// This tick (sibling of the Reaper, same wall-clock loop) detects the claimable
// campaign job in a group WITHOUT coverage (no group_assignment with a preferred
// chip) and:
//   1. CLOSES it terminally `state='not_delivered', terminal_reason='no_coverage'`
//      (unblocks the group_discovered gate — it can never be claimed without a chip);
//   2. DECREMENTS `expected_groups` of the matching campaign_link_status row and
//      RE-CHECKS the closing CAS — so the link closes ⚠️/❌ without waiting for the
//      impossible (nothing is lost silently: the group shows up as discovered in the
//      UI via the notification, not as an eternal ⌛). When coverage returns, the
//      job re-enters as a NEW cycle (re-reserved by the pipeline).
//
// Returns the newly-discovered groups for the edge to emit `group_discovered`
// (emit() itself rechecks the gate — now true because we just marked it).

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";

export interface CoverageDeps {
  db: PrismaClient;
  now?: () => Date;
}

export interface DiscoveredRow {
  jobId: string;
  groupId: string;
}

interface MarkedRow {
  job_id: string;
  group_id: string;
  campaign_id: string;
  canonical_product_id: string | null;
}

/**
 * Sweeps claimable campaign jobs in groups without coverage, closes them
 * terminally `no_coverage`, and adjusts the link-status accounting so it doesn't
 * stall on ⌛. Idempotent: re-running doesn't re-close (the WHERE requires
 * state='pending' AND locked_by IS NULL).
 *
 * Returns the newly-closed groups (1 entry per job) for the edge to emit
 * `group_discovered`.
 */
export async function sweepCoverage(
  deps: CoverageDeps,
  accountId: string,
): Promise<DiscoveredRow[]> {
  const now = (deps.now ?? (() => new Date()))();

  return withAccount(
    accountId,
    async (tx) => {
      // (1) CLOSE no_coverage the claimable campaign jobs in groups WITHOUT a
      //     preferred chip (no coverage). LEFT JOIN to the reservation to recover
      //     product+cycle (immutable) and close the link-status accounting.
      const marked = await tx.$queryRaw<MarkedRow[]>`
        UPDATE job p
        SET state = 'not_delivered', terminal_reason = 'no_coverage', updated_at = ${now}
        FROM reservation_cooldown rc
        WHERE p.account_id = ${accountId}
          AND p.state = 'pending'
          AND p.locked_by IS NULL
          AND p.round_at <= ${now}
          AND p.source = 'campaign'
          AND rc.account_id = p.account_id
          AND rc.job_id = p.job_id
          AND NOT EXISTS (
            SELECT 1 FROM group_assignment a
            WHERE a.group_id = p.group_id
              AND a.preferred_chip_id IS NOT NULL
          )
        RETURNING p.job_id, p.group_id, p.batch_id AS campaign_id,
                  rc.canonical_product_id, rc.cooldown_cycle
      `;

      // (2) per marked job: decrement expected_groups of the link-status for the
      //     same (campaign×product×cycle) and re-check the close. If after
      //     decrementing terminal === expected, close now (without the orphan job).
      for (const m of marked) {
        if (!m.canonical_product_id) continue;
        // The cycle travels in the RETURNING as a Postgres bigint → Prisma returns
        // it as bigint; we reuse it via a subquery keyed by job_id so as not to
        // depend on the serialized type. Decrement only while the row is in_progress.
        await tx.$executeRaw`
          WITH alvo AS (
            SELECT cls.id
            FROM campaign_link_status cls
            JOIN reservation_cooldown rc
              ON rc.account_id = cls.account_id
             AND rc.canonical_product_id = cls.canonical_product_id
             AND rc.cooldown_cycle = cls.cooldown_cycle
            WHERE cls.campaign_id = ${m.campaign_id}
              AND rc.job_id = ${m.job_id}
              AND cls.status = 'in_progress'
            LIMIT 1
          )
          UPDATE campaign_link_status cls
          SET expected_groups = GREATEST(cls.expected_groups - 1, cls.terminal_groups),
              updated_at = ${now}
          FROM alvo
          WHERE cls.id = alvo.id
        `;
        // RE-CHECK close: if terminal reached expected after the decrement, close
        // monotonically (hourglass CAS). delivered===expected→✅,
        // delivered===0→❌, otherwise ⚠️.
        await tx.$executeRaw`
          UPDATE campaign_link_status cls
          SET status = (CASE WHEN cls.delivered_groups >= cls.expected_groups THEN 'completed'
                             WHEN cls.delivered_groups = 0                      THEN 'not_blasted'
                             ELSE 'partial' END)::"LinkStatus",
              applied_reaction = (CASE WHEN cls.delivered_groups >= cls.expected_groups THEN 'check'
                                      WHEN cls.delivered_groups = 0                      THEN 'x'
                                      ELSE 'warn' END)::"ReactionApplied",
              updated_at = ${now}
          FROM reservation_cooldown rc
          WHERE rc.job_id = ${m.job_id}
            AND cls.campaign_id = ${m.campaign_id}
            AND cls.canonical_product_id = rc.canonical_product_id
            AND cls.cooldown_cycle = rc.cooldown_cycle
            AND cls.status = 'in_progress'
            AND cls.applied_reaction = 'hourglass'
            AND cls.terminal_groups >= cls.expected_groups
        `;
      }

      return marked.map((m) => ({ jobId: m.job_id, groupId: m.group_id }));
    },
    deps.db,
  );
}
