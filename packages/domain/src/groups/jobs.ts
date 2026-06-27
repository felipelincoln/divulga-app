// GROUPS ops — IMPURE group lifecycle helpers (DB writes). The PURE rules live in
// @divulga/contracts (groups.ts); this is the single home for the side-effecting
// "cancel a group's pending jobs" operation, consumed by the api router AND the
// worker's leaveGroup hook so neither re-implements it.

import type { Prisma } from "@divulga/db";

// Cancel a group's pending + UNLOCKED jobs — a disabled/left group is INERT, and a
// re-enabled (or re-joined) one must not fire links queued before. Mirrors
// queue.cancel: row → not_delivered, durable jobTombstone finalState → cancelled.
// Locked (in-flight, lockedBy != null) jobs are left to finish. updateMany runs
// FIRST (atomic terminal of exactly the pending+unlocked rows), THEN we re-read by
// terminalReason to tombstone — so a job leased between the two never gets an orphan
// tombstone, and re-disable / the enable sweep stay idempotent.
export async function cancelGroupJobs(
  tx: Prisma.TransactionClient,
  accountId: string,
  groupId: string,
  reason = "group disabled",
): Promise<void> {
  const upd = await tx.job.updateMany({
    where: { accountId, groupId, state: "pending", lockedBy: null },
    data: { state: "not_delivered", terminalReason: reason },
  });
  if (upd.count === 0) return;
  const cancelled = await tx.job.findMany({
    where: {
      accountId,
      groupId,
      state: "not_delivered",
      terminalReason: reason,
    },
    select: { jobId: true },
  });
  await tx.jobTombstone.createMany({
    data: cancelled.map((j) => ({
      jobId: j.jobId,
      accountId,
      finalState: "cancelled" as const,
    })),
    skipDuplicates: true,
  });
}
