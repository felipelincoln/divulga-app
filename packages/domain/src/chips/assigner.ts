// ASSIGNER — group → chip, greedy least-loaded, incremental and stable. DESIGN §7.
//
// Singleton worker per account, driven by an invalidation event (debounced).
// Recalculates only on a DURABLE change (chip joins/leaves/is banned, membership
// changes, volume shifts). Writes group_assignment {primary_chip_id} and mirrors
// group.primary_chip_id.
//
// Assignment is a PREFERENCE, not a lock: it defines who TRIES to pull first. The
// hard exclusivity is the per-job claim lease (queue). Invalidation never shortens
// an active lease — the new primary only pulls once the current lease expires/is
// yielded.
//
// Algorithm (no solver):
//  1. Per-group eligibility: chips with chip_group(participates, can_send) +
//     chip.state=active + operable session.
//  2. FORCED: a group with a single candidate → necessarily goes to it.
//  3. REST least-loaded: each group → the candidate with the LOWEST accumulated
//     load (load = group.avg_daily_volume). Tie → keeps the CURRENT assignment.
//  4. INCREMENTAL/STABLE: starts from the current; reshuffles only what's needed.
//  5. FAILOVER is NOT a designated chip: when the primary is down, ANY eligible
//     participant of the group covers (computed at runtime in chipLanes).

import type { PrismaClient } from "@divulga/db";
import { withAccount, Prisma } from "@divulga/db";
import { GROUP_ELIGIBLE, sqlGroupEligible } from "@divulga/contracts";
import type { ChipId, GroupId } from "@divulga/queue";

// group.primary_chip_id is a denormalized mirror of the assignment; the `group` table is
// owned by the groups module, so the mirror write goes through its seam (chips → groups).
import { setGroupPrimaryChip } from "../groups/record.js";

export interface AssignerDeps {
  db: PrismaClient;
  /** Sessions operable NOW (chips with an open socket). Default: all active. */
  sessionOperable?: (chipId: ChipId) => boolean;
}

export interface GroupAssignmentResult {
  groupId: GroupId;
  primary: ChipId | null;
}

interface EligibleGroup {
  groupId: string;
  volume: number;
  currentPrimary: string | null;
  /** Manual HARD pin: when set AND still an eligible candidate, FORCES the primary. */
  pinned: string | null;
  candidates: string[]; // eligible chip ids
}

export class Assigner {
  private readonly db: PrismaClient;
  private readonly sessionOperable: (chipId: ChipId) => boolean;

  constructor(deps: AssignerDeps) {
    this.db = deps.db;
    this.sessionOperable = deps.sessionOperable ?? (() => true);
  }

  /**
   * Recalculates the account's assignment and PERSISTS it (group_assignment +
   * mirror in group.primary_chip_id). Returns the resulting plan.
   */
  async recalculate(accountId: string): Promise<GroupAssignmentResult[]> {
    const groups = await this.loadEligible(accountId);

    // Plan = incremental least-loaded.
    const assignmentPlan = plan(groups);

    // Persist group_assignment + mirror. Upsert in a CANONICAL groupId order so two
    // concurrent recalculates (the worker on a membership event + the API on a chip
    // lifecycle change) acquire the per-group row locks in the SAME order — no AB-BA
    // deadlock (40P01). The returned plan keeps its volume-desc order (callers don't
    // depend on persist order).
    const ordered = [...assignmentPlan].sort((a, b) =>
      a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0,
    );
    await withAccount(
      accountId,
      async (tx) => {
        for (const r of ordered) {
          await tx.groupAssignment.upsert({
            where: { groupId: r.groupId },
            update: {
              primaryChipId: r.primary,
              recalculatedAt: new Date(),
            },
            create: {
              groupId: r.groupId,
              primaryChipId: r.primary,
            },
          });
          await setGroupPrimaryChip(tx, r.groupId, r.primary ?? null);
        }
      },
      this.db,
    );

    return assignmentPlan.map((r) => ({
      groupId: r.groupId as GroupId,
      primary: (r.primary as ChipId) ?? null,
    }));
  }

  /**
   * Lanes a chip can serve NOW. Returns the active groups where this chip is EITHER
   * the stored `primary`, OR — while the primary is DOWN (disabled, missing, or its
   * session not `open`) — an ELIGIBLE PARTICIPANT of the group (chip_group
   * participates+can_send, chip active). FAILOVER: any eligible chip covers
   * temporarily for a downed primary WITHOUT mutating the stored `primary_chip_id`
   * (stability — the primary resumes on recovery; a long-downtime reassignment is a
   * separate scheduler, deliberately not here).
   *
   * INVARIANT A (≤1 chip in-flight per group) is NOT weakened: this only widens
   * WHO is eligible to claim. The queue claim's `NOT EXISTS` + `FOR UPDATE SKIP
   * LOCKED` still guarantee a single chip holds a given group's in-flight job.
   */
  async chipLanes(accountId: string, chipId: ChipId): Promise<GroupId[]> {
    const rows = await withAccount(
      accountId,
      (tx) =>
        tx.$queryRaw<{ id: string }[]>`
          SELECT DISTINCT g.id
          FROM "group" g
          JOIN group_assignment ga ON ga.group_id = g.id
          LEFT JOIN chip pref ON pref.id = ga.primary_chip_id
          WHERE g.account_id = ${accountId}
            -- canonical dispatch-target rule (state+membership+enabled); see
            -- @divulga/contracts groups.ts (sqlGroupEligible).
            AND ${Prisma.raw(sqlGroupEligible("g"))}
            AND (
              ga.primary_chip_id = ${chipId}
              OR (
                -- a primary IS assigned but it's DOWN → any eligible participant covers
                ga.primary_chip_id IS NOT NULL
                AND (
                  pref.id IS NULL
                  OR pref.session_state <> 'open'::"SessionState"
                  OR pref.state <> 'active'::"LifecycleState"
                )
                AND EXISTS (
                  SELECT 1
                  FROM chip_group cg
                  JOIN chip c ON c.id = cg.chip_id
                  WHERE cg.group_id = g.id
                    AND cg.chip_id = ${chipId}
                    AND cg.participates = TRUE
                    AND cg.can_send = TRUE
                    AND c.state = 'active'::"LifecycleState"
                )
              )
            )
        `,
      this.db,
    );
    return rows.map((r) => r.id as GroupId);
  }

  private async loadEligible(accountId: string): Promise<EligibleGroup[]> {
    return withAccount(
      accountId,
      async (tx) => {
        const groups = await tx.group.findMany({
          // canonical dispatch-target rule — ADDS membership:'active' to the prior
          // state+enabled filter (intended: a 'left' group is no longer assignable).
          where: { accountId, ...GROUP_ELIGIBLE },
          select: {
            id: true,
            avgDailyVolume: true,
            primaryChipId: true,
            assignment: { select: { pinnedChipId: true } },
            chipGroups: {
              where: {
                participates: true,
                canSend: true,
                chip: { state: "active" },
              },
              select: { chipId: true },
            },
          },
        });

        return groups.map((g) => ({
          groupId: g.id,
          volume: Number(g.avgDailyVolume),
          currentPrimary: g.primaryChipId,
          pinned: g.assignment?.pinnedChipId ?? null,
          candidates: g.chipGroups
            .map((cg) => cg.chipId)
            .filter((c) => this.sessionOperable(c as ChipId)),
        }));
      },
      this.db,
    );
  }
}

/**
 * PURE core of the algorithm (testable without DB). Assigns each group to a
 * primary chip (least-loaded, stable). Load = sum of the volume of the groups
 * already assigned to that chip. No designated fallback — failover is computed at
 * runtime from group membership (see Assigner.chipLanes).
 */
export function plan(groups: EligibleGroup[]): Array<{
  groupId: string;
  primary: string | null;
}> {
  const load = new Map<string, number>();
  const result: Array<{ groupId: string; primary: string | null }> = [];

  // 1a. PINNED first — a manual hard pin FORCES the primary whenever the pinned chip
  //     is still an eligible candidate (overrides load-balancing for that group). It
  //     fixes load like a forced group. A pin to a now-ineligible chip is ignored
  //     (falls through to greedy below — the pin is "prefer if available").
  const pinned = groups.filter((g) => g.pinned && g.candidates.includes(g.pinned));
  const pinnedIds = new Set(pinned.map((g) => g.groupId));

  // 1b. FORCED (single candidate) — necessarily go to it. (Skip ones already pinned.)
  const forced = groups.filter(
    (g) => !pinnedIds.has(g.groupId) && g.candidates.length === 1,
  );
  const rest = groups.filter(
    (g) => !pinnedIds.has(g.groupId) && g.candidates.length !== 1,
  );

  for (const g of pinned) {
    const chip = g.pinned!;
    load.set(chip, (load.get(chip) ?? 0) + g.volume);
    result.push({ groupId: g.groupId, primary: chip });
  }

  for (const g of forced) {
    const chip = g.candidates[0]!;
    load.set(chip, (load.get(chip) ?? 0) + g.volume);
    result.push({ groupId: g.groupId, primary: chip });
  }

  // 2. REST least-loaded, processing HIGHEST-volume groups first (stable greedy
  //    bin-packing). Load tie → keeps the current assignment (stability).
  const sortedRest = [...rest].sort((a, b) => b.volume - a.volume);
  for (const g of sortedRest) {
    if (g.candidates.length === 0) {
      result.push({ groupId: g.groupId, primary: null });
      continue;
    }
    // Pick the lowest-load candidate; tie → the current one, else the 1st.
    const sorted = [...g.candidates].sort((c1, c2) => {
      const d = (load.get(c1) ?? 0) - (load.get(c2) ?? 0);
      if (d !== 0) return d;
      // stability: the current primary wins the tiebreak.
      if (c1 === g.currentPrimary) return -1;
      if (c2 === g.currentPrimary) return 1;
      return c1 < c2 ? -1 : 1;
    });
    const primary = sorted[0]!;
    load.set(primary, (load.get(primary) ?? 0) + g.volume);
    result.push({ groupId: g.groupId, primary });
  }

  return result;
}
