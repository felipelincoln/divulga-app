// CHIPS — the chip↔group PARTICIPATION transitions on `chip_group` (the membership half
// of the join: which chips are IN which groups). Owned by the CHIPS module because a
// chip's participation is a chip concern (the curation half — canSend/isAdmin — lives in
// store.ts). tx-threaded so the worker's membership engine composes them in its own tx.
// The single creator (discovery) + drop-writer of `chip_group` participation rows.

import type { Prisma } from "@divulga/db";

/**
 * Discovery: ensure a chip↔group participation row exists with `participates=true` (a chip
 * is seen IN a group). Idempotent upsert. The ONLY creator of `chip_group` rows — relations
 * are born from discovery; curation (store.ts) only flips canSend on existing ones.
 */
export function ensureChipParticipates(
  tx: Prisma.TransactionClient,
  accountId: string,
  chipId: string,
  groupId: string,
): Promise<unknown> {
  return tx.chipGroup.upsert({
    where: { chipId_groupId: { chipId, groupId } },
    update: { participates: true },
    create: { chipId, groupId, accountId, participates: true },
  });
}

/**
 * A chip is no longer in a group: flip its participation off and report whether the group
 * just lost its LAST cover. Flips ONLY a row currently participating so `changed` reports
 * the REAL transition (callers log "left the group" exactly once). Owns the `chip_group`
 * flip; the caller flips the group to `membership='left'` (groups module markGroupLeft)
 * when `leftUncovered`, and decides whether to cancel the group's pending jobs.
 */
export async function clearChipParticipation(
  tx: Prisma.TransactionClient,
  accountId: string,
  chipId: string,
  groupId: string,
): Promise<{ changed: boolean; leftUncovered: boolean }> {
  const flip = await tx.chipGroup.updateMany({
    where: { accountId, chipId, groupId, participates: true },
    data: { participates: false },
  });
  const changed = flip.count > 0;
  const stillCovered = await tx.chipGroup.count({
    where: { groupId, participates: true },
  });
  return { changed, leftUncovered: stillCovered === 0 };
}
