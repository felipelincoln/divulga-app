// GROUPS — the single WRITER of the member set (`group_member`) and the member-change
// log (`member_event`). The membership ENGINE in apps/workers owns the salt + pseudonym
// hashing (account-privacy) and passes ALREADY-HASHED member ids in; these tx-threaded
// seams own the DB diff/delta + the count anchoring. Two write modes converge on the
// same count source: reconcile anchors to COUNT(group_member); the realtime push moves
// it incrementally. RLS/account scope is set by the caller's withAccount tx.

import type { Prisma } from "@divulga/db";

import { incrementGroupMembersCount, setGroupMembersCount } from "./record.js";

export type MemberAction = "joined" | "left";

/**
 * Full set-diff reconcile of a group's member set from a COMPLETE snapshot of member
 * hashes (connect / Refresh). Cold-start (no existing rows) seeds the set WITHOUT emitting
 * `joined` events (it's a baseline, not real joins). Writes member events (joined/left),
 * the materialized `group_member` set, and anchors `membersCount` to COUNT — the single
 * source both writers converge on. Returns the join/leave counts (cosmetic).
 */
export async function reconcileGroupMembers(
  tx: Prisma.TransactionClient,
  accountId: string,
  groupId: string,
  currentHashes: Set<string>,
  now: Date,
): Promise<{ joined: number; left: number }> {
  const rows = await tx.groupMember.findMany({
    where: { groupId },
    select: { userHash: true },
  });
  const existing = new Set(rows.map((r) => r.userHash));
  const coldStart = existing.size === 0;
  const joined = [...currentHashes].filter((h) => !existing.has(h));
  const left = [...existing].filter((h) => !currentHashes.has(h));

  if (!coldStart && joined.length > 0) {
    await tx.memberEvent.createMany({
      data: joined.map((h) => ({
        accountId, groupId, userHash: h, action: "joined" as const, ts: now,
      })),
    });
  }
  if (!coldStart && left.length > 0) {
    await tx.memberEvent.createMany({
      data: left.map((h) => ({
        accountId, groupId, userHash: h, action: "left" as const, ts: now,
      })),
    });
  }
  if (joined.length > 0) {
    await tx.groupMember.createMany({
      data: joined.map((h) => ({ accountId, groupId, userHash: h })),
      skipDuplicates: true,
    });
  }
  if (left.length > 0) {
    await tx.groupMember.deleteMany({
      where: { groupId, userHash: { in: left } },
    });
  }
  // membersCount = COUNT(group_member) — the real UNION across chips (NOT one chip's
  // view), the same source the push path increments. The two writers converge.
  const total = await tx.groupMember.count({ where: { groupId } });
  await setGroupMembersCount(tx, groupId, total, now);
  return { joined: joined.length, left: left.length };
}

/**
 * Incremental member delta from a realtime join/leave push: appends member events, moves
 * the materialized set, and adjusts `membersCount` by the REAL number of rows changed
 * (NOT an absolute COUNT — that would zero an unseeded set; the reconcile re-anchors it).
 * Returns the signed change.
 */
export async function applyMemberDelta(
  tx: Prisma.TransactionClient,
  accountId: string,
  groupId: string,
  hashes: string[],
  action: MemberAction,
  now: Date,
): Promise<{ change: number }> {
  await tx.memberEvent.createMany({
    data: hashes.map((h) => ({ accountId, groupId, userHash: h, action, ts: now })),
  });
  let change: number;
  if (action === "joined") {
    const r = await tx.groupMember.createMany({
      data: hashes.map((h) => ({ accountId, groupId, userHash: h })),
      skipDuplicates: true,
    });
    change = r.count;
  } else {
    const r = await tx.groupMember.deleteMany({
      where: { groupId, userHash: { in: hashes } },
    });
    change = -r.count;
  }
  if (change !== 0) await incrementGroupMembersCount(tx, groupId, change);
  return { change };
}

/** GC: prune member-change events older than the cutoff (rolling retention window). */
export function pruneMemberEvents(
  tx: Prisma.TransactionClient,
  accountId: string,
  cutoff: Date,
): Promise<unknown> {
  return tx.memberEvent.deleteMany({
    where: { accountId, ts: { lt: cutoff } },
  });
}
