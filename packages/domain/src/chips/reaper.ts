// REAPER — singleton worker per account. DESIGN §5.
//
// Closes out a dead number (expired job lease, consumer died without ack/nack)
// BRANCHING by DISPATCH — because a DISPATCHED job can't go back to another
// number's failover (bug-door #1). Does NOT call queue.reapStaleJobs blindly (that
// re-presents EVERYTHING); reimplements the branching here, since the JOIN with
// `despacho` is chips-domain state.
//
//  - NOT dispatched            → back to eligible (free for failover). Reservation stands.
//  - dispatched, !send_called  → REVERTS the debit + DELETES dispatch + reopens failover.
//  - dispatched,  send_called  → dispatch_uncertain: closes DELIVERED conservatively +
//                                tombstone + feedback/notification. NEVER another number.
//
// Also sweeps orphaned lane leases (delegated to the queue) so the assigner reacts.

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import type { AccountId, Queue, GroupId } from "@divulga/queue";

import { NOTIF_NOOP, type NotificationsPort } from "../notifications/port.js";
import { dayInTz } from "./balance.js";
import { sweepCoverage } from "./coverage.js";

export interface ReaperDeps {
  db: PrismaClient;
  queue: Queue;
  /** Account timezone to derive the balance day on the revert. */
  accountTz: string;
  /**
   * Notifications port (additive side effect). Default = no-op. Emits
   * `dispatch_uncertain` (advisory) on the POST-SEND branch — the number died after
   * calling send, we close "delivered" conservatively without resending.
   * entityRef = the job's group. Also emits `group_discovered` when the coverage
   * sweep marks a campaign job `awaiting_coverage` (group without a curated chip).
   */
  notif?: NotificationsPort;
  now?: () => Date;
}

export interface ReaperResult {
  /** Lanes freed by an orphaned lease (the assigner may react). */
  freeLanes: GroupId[];
  /** Non-dispatched jobs reopened for failover. */
  reopenedFailover: string[];
  /** Pre-send dispatched jobs reverted (debit returned) + reopened. */
  reverted: string[];
  /** Post-send jobs closed conservatively as delivered (dispatch_uncertain). */
  closedUncertain: string[];
  /** Groups freshly marked awaiting_coverage (group_discovered emitted). */
  noCoverage: GroupId[];
}

interface ExpiredRow {
  job_id: string;
  group_id: string;
}

interface DispatchMini {
  chipId: string;
  sendCalled: boolean;
}

export class Reaper {
  private readonly db: PrismaClient;
  private readonly queue: Queue;
  private readonly accountTz: string;
  private readonly notif: NotificationsPort;
  private readonly now: () => Date;

  constructor(deps: ReaperDeps) {
    this.db = deps.db;
    this.queue = deps.queue;
    this.accountTz = deps.accountTz;
    this.notif = deps.notif ?? NOTIF_NOOP;
    this.now = deps.now ?? (() => new Date());
  }

  async tick(accountId: string): Promise<ReaperResult> {
    const now = this.now();
    const day = dayInTz(now, this.accountTz);

    // A. Orphaned lane leases → free the lane (the queue makes it acquirable again).
    const freeLanes = await this.queue.reapStaleLeases(accountId as AccountId);

    const reopenedFailover: string[] = [];
    const reverted: string[] = [];
    const closedUncertain: string[] = [];
    // Groups of the uncertain-closed jobs, to notify POST-COMMIT (entity=group).
    const uncertainGroups: string[] = [];

    // B. Jobs with an expired JOB lease, branching by dispatch.
    await withAccount(
      accountId,
      async (tx) => {
        const expired = await tx.$queryRaw<ExpiredRow[]>`
          SELECT job_id, group_id FROM job
          WHERE account_id = ${accountId}
            AND state = 'pending' AND sub_state = 'on_lease'
            AND available_at IS NOT NULL AND available_at < ${now}
          FOR UPDATE SKIP LOCKED
        `;

        for (const p of expired) {
          const d = (await tx.dispatch.findUnique({
            where: { jobId: p.job_id },
            select: { chipId: true, sendCalled: true },
          })) as DispatchMini | null;

          if (!d) {
            // NOT DISPATCHED: the number died before dispatching → free for failover.
            await tx.$executeRaw`
              UPDATE job SET sub_state = 'eligible', available_at = NULL,
                terminal_reason = NULL, updated_at = ${now}
              WHERE job_id = ${p.job_id}
            `;
            reopenedFailover.push(p.job_id);
          } else if (!d.sendCalled) {
            // DISPATCHED, PRE-SEND: wire untouched → revert + clean up + reopen.
            await tx.$executeRaw`
              UPDATE daily_balance SET consumed = consumed - 1, updated_at = ${now}
              WHERE chip_id = ${d.chipId} AND day = ${day}::date AND consumed > 0
            `;
            await tx.$executeRaw`DELETE FROM dispatch WHERE job_id = ${p.job_id}`;
            await tx.$executeRaw`
              UPDATE job SET sub_state = 'eligible', available_at = NULL,
                terminal_reason = NULL, updated_at = ${now}
              WHERE job_id = ${p.job_id}
            `;
            reverted.push(p.job_id);
          } else {
            // DISPATCHED, POST-SEND (send_called, no ack): dispatch_uncertain →
            // closes DELIVERED conservatively. NEVER reopens for another number. The
            // tombstone ensures the number's late retry fails the CAS (no-op).
            await tx.$executeRaw`
              UPDATE job SET state = 'delivered', sub_state = NULL,
                terminal_reason = 'dispatch_uncertain', available_at = NULL,
                updated_at = ${now}
              WHERE job_id = ${p.job_id} AND state = 'pending'
            `;
            await tx.jobTombstone.create({
              data: {
                jobId: p.job_id,
                accountId,
                finalState: "delivered",
                terminalizedAt: now,
              },
            });
            closedUncertain.push(p.job_id);
            uncertainGroups.push(p.group_id);
          }
        }
      },
      this.db,
    );

    // POST-COMMIT NOTIFICATION (additive side effect): each job closed as
    // dispatch_uncertain warns the user (informational advisory, anti-duplicate
    // already applied; coalesces per group within the catalog window). Best-effort.
    for (const groupId of uncertainGroups) {
      await this.notif.emit({ type: "dispatch_uncertain", entityRef: groupId });
    }

    // C. COVERAGE SWEEP — campaign jobs `eligible` in groups without a curated chip
    //    become `awaiting_coverage` (unblocks the group_discovered gate) and the
    //    link-status closes without stalling on ⌛. POST-COMMIT emits the notification
    //    per newly-discovered group (emit() rechecks the gate — now true). Best-effort.
    const discovered = await sweepCoverage(
      { db: this.db, now: this.now },
      accountId,
    );
    const discoveredGroups = [...new Set(discovered.map((d) => d.groupId))];
    for (const groupId of discoveredGroups) {
      await this.notif.emit({ type: "group_discovered", entityRef: groupId });
    }

    return {
      freeLanes,
      reopenedFailover,
      reverted,
      closedUncertain,
      noCoverage: discoveredGroups as GroupId[],
    };
  }
}
