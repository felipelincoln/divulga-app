// INVITES — canonical PURE rules for the invite router (no DB, no I/O). Two
// derivations the router CRUD + reconcile share: the seeded optimistic space a group
// starts at, and the diff that re-syncs a link's group set without disturbing the
// space of the groups that stay. Mirrors contracts/chips.ts (pure rules in contracts,
// the DB owner in @divulga/domain).

/**
 * The optimistic-reservation space a group is SEEDED with: limit − members, clamped at
 * 0. A null/unknown member count seeds the FULL limit — optimistic, so a brand-new
 * link routes immediately; a send-time over-estimate self-corrects via the group-full
 * re-route + the periodic reconcile. Same formula for the initial seed
 * (InviteLinkStore) and the periodic reconcile (Router.reconcileSpace).
 */
export function seedSpace(
  memberLimit: number,
  membersCount: number | null | undefined,
): number {
  return Math.max(0, memberLimit - (membersCount ?? 0));
}

/**
 * Diffs a link's current group set against the target: which to REMOVE, which to
 * INSERT, which to KEEP. Keeping is what preserves the existing estimated_space — the
 * old delete-all+recreate reset it to 0 (bug 4.3). Order-independent; dedups both sides.
 */
export function diffGroupSet(
  current: string[],
  target: string[],
): { remove: string[]; insert: string[]; keep: string[] } {
  const currentSet = new Set(current);
  const targetSet = new Set(target);
  const remove = [...currentSet].filter((g) => !targetSet.has(g));
  const insert = [...targetSet].filter((g) => !currentSet.has(g));
  const keep = [...currentSet].filter((g) => targetSet.has(g));
  return { remove, insert, keep };
}
