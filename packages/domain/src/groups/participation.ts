// GROUPS ops — the chip↔group PARTICIPATION transition (DB write). The single home for
// "a chip is no longer in a group" so the worker's three membership seams (the reaper's
// bulk reap, the realtime leaveGroup hook, and the on-send NotParticipant proof) can't
// diverge on the membership flip (they used to: one of them re-derived it slightly
// differently and another skipped the job-cancel entirely).

import type { Prisma } from "@divulga/db";

/**
 * Clears a chip's participation snapshot in a group and, if NO chip covers the group any
 * more, flips the group to `membership='left'`. Idempotent. Returns `{ leftUncovered }` —
 * whether the group just lost its LAST cover. The CALLER decides whether to also cancel
 * the group's pending jobs (an uncovered group should — see cancelGroupJobs): the reaper
 * and the NotParticipant proof cancel only when leftUncovered; leaveGroup cancels
 * unconditionally (its own policy). This op owns ONLY the participation + membership flip.
 */
export async function dropChipParticipation(
  tx: Prisma.TransactionClient,
  accountId: string,
  chipId: string,
  groupId: string,
): Promise<{ leftUncovered: boolean; changed: boolean }> {
  // Flip ONLY a row currently participating → `changed` reports the REAL transition, so
  // callers can log "left the group" exactly once (the realtime leaveGroup hook and the
  // on-send NotParticipant proof can both fire for the same leave).
  const flip = await tx.chipGroup.updateMany({
    where: { accountId, chipId, groupId, participates: true },
    data: { participates: false },
  });
  const changed = flip.count > 0;
  const stillCovered = await tx.chipGroup.count({
    where: { groupId, participates: true },
  });
  if (stillCovered === 0) {
    await tx.group.update({
      where: { id: groupId },
      data: { membership: "left" },
    });
    return { leftUncovered: true, changed };
  }
  return { leftUncovered: false, changed };
}
