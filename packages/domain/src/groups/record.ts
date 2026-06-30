// GROUPS — the single WRITER of the `group` record (discovery + membership + the
// denormalized primary-chip mirror + count stamps). The membership ENGINE lives in
// apps/workers (it owns the snapshot diff + salt/hashing + the tx), but every `group`
// table write goes through one of these tx-threaded seams so the worker, the assigner,
// and the chip store can't diverge on how a group row is mutated. Mirrors the
// tx-threaded pattern of jobs.ts (cancelGroupJobs). RLS/account scope is set by the
// caller's surrounding withAccount tx.

import type { Prisma } from "@divulga/db";

/** A group as seen in a live WhatsApp snapshot (the discovery/refresh input). */
export interface GroupSnapshot {
  jid: string;
  /** group subject (required in schema; WhatsApp groups always carry one). */
  subject: string;
  /** absolute member count from the snapshot; null/0 = unknown (don't stamp). */
  members: number | null;
}

/**
 * Upserts a discovered/seen group and promotes a `discovered`|`left` membership back to
 * `active` (a re-join or first discovery). UPDATE never touches membership (preserves an
 * already-set full/ineligible); CREATE starts `active`. The members stamp is written only
 * with a real positive count (a fetch without a count must not zero the stored value).
 * The single creator + discovery-writer of the `group` row. Returns the group id.
 */
export async function upsertGroupFromSnapshot(
  tx: Prisma.TransactionClient,
  accountId: string,
  snap: GroupSnapshot,
  now: Date,
): Promise<{ id: string }> {
  const countPatch =
    snap.members != null && snap.members > 0
      ? { membersCount: snap.members, membersCountReadAt: now }
      : {};
  const group = await tx.group.upsert({
    where: { accountId_jid: { accountId, jid: snap.jid } },
    update: { subject: snap.subject, ...countPatch },
    create: {
      accountId,
      jid: snap.jid,
      subject: snap.subject,
      membership: "active",
      ...countPatch,
    },
  });
  if (group.membership === "discovered" || group.membership === "left") {
    await tx.group.update({ where: { id: group.id }, data: { membership: "active" } });
  }
  return { id: group.id };
}

/** Anchors the group's member count to an ABSOLUTE value + freshness stamp (reconcile /
 *  admin snapshot). */
export function setGroupMembersCount(
  tx: Prisma.TransactionClient,
  groupId: string,
  count: number,
  readAt: Date,
): Promise<unknown> {
  return tx.group.update({
    where: { id: groupId },
    data: { membersCount: count, membersCountReadAt: readAt },
  });
}

/** Adjusts the member count by a signed DELTA (realtime push). Never goes below the real
 *  set since the delta is the count of rows actually changed. */
export function incrementGroupMembersCount(
  tx: Prisma.TransactionClient,
  groupId: string,
  delta: number,
): Promise<unknown> {
  return tx.group.update({
    where: { id: groupId },
    data: { membersCount: { increment: delta } },
  });
}

/** Flips the group to `membership='left'` — no chip covers it any more (set by the
 *  caller after a chip's participation drop leaves it uncovered). */
export function markGroupLeft(
  tx: Prisma.TransactionClient,
  groupId: string,
): Promise<unknown> {
  return tx.group.update({ where: { id: groupId }, data: { membership: "left" } });
}

/** Mirrors the assignment's primary chip onto the group row (read convenience for the
 *  coverage UI). The assigner is the only caller. */
export function setGroupPrimaryChip(
  tx: Prisma.TransactionClient,
  groupId: string,
  chipId: string | null,
): Promise<unknown> {
  return tx.group.update({ where: { id: groupId }, data: { primaryChipId: chipId } });
}

/** Clears the primary-chip mirror for a removed chip (cascade from deleteChip). */
export function clearGroupPrimaryChipForChip(
  tx: Prisma.TransactionClient,
  chipId: string,
): Promise<unknown> {
  return tx.group.updateMany({
    where: { primaryChipId: chipId },
    data: { primaryChipId: null },
  });
}
