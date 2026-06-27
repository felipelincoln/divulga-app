// GROUPS ops — IMPURE group lifecycle helpers (DB writes). The PURE rules live in
// @divulga/contracts (groups.ts); this is the single home for the side-effecting
// "cancel a group's pending jobs" operation, consumed by the api router AND the
// worker's leaveGroup hook so neither re-implements it.

import { terminalPendingJobs } from "@divulga/queue";
import type { Prisma } from "@divulga/db";

// Cancel a group's pending + UNLOCKED jobs (a disabled/left group is INERT; a
// re-enabled/re-joined one must not fire links queued before). Delegates to the
// queue's single cancel-tombstone primitive — domain owns "which jobs" (the group),
// the queue owns "how to terminal them".
export async function cancelGroupJobs(
  tx: Prisma.TransactionClient,
  accountId: string,
  groupId: string,
  reason = "group disabled",
): Promise<void> {
  await terminalPendingJobs(tx, accountId, { groupId }, reason);
}
