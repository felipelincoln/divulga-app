// ASSIGNER — group → chip, greedy least-loaded, incremental and stable. DESIGN §7.
//
// Singleton worker per account, driven by an invalidation event (debounced).
// Recalculates only on a DURABLE change (chip joins/leaves/is banned, membership
// changes, volume shifts). Writes group_assignment {preferred_chip_id,
// fallback_chip_id} and mirrors group.preferred_chip_id.
//
// Assignment is a PREFERENCE, not a lock: it defines who TRIES to pull first. The
// hard exclusivity is the per-job claim lease (queue). Invalidation never shortens
// an active lease — the new preferred only pulls once the current lease expires/is
// yielded.
//
// Algorithm (no solver):
//  1. Per-group eligibility: chips with chip_group(participates, can_send) +
//     chip.state=active + operable session.
//  2. FORCED: a group with a single candidate → necessarily goes to it.
//  3. REST least-loaded: each group → the candidate with the LOWEST accumulated
//     load (load = group.avg_daily_volume). Tie → keeps the CURRENT assignment.
//  4. INCREMENTAL/STABLE: starts from the current; reshuffles only what's needed.
//  5. FALLBACK: 2nd-best eligible candidate (runtime preference).

import type { PrismaClient } from "@divulga/db";
import { withAccount, Prisma } from "@divulga/db";
import { GROUP_ELIGIBLE, sqlGroupEligible } from "@divulga/contracts";
import type { ChipId, GroupId } from "@divulga/queue";

export interface AssignerDeps {
  db: PrismaClient;
  /** Sessions operable NOW (chips with an open socket). Default: all active. */
  sessionOperable?: (chipId: ChipId) => boolean;
}

export interface GroupAssignmentResult {
  groupId: GroupId;
  preferred: ChipId | null;
  fallback: ChipId | null;
}

interface EligibleGroup {
  groupId: string;
  volume: number;
  currentPreferred: string | null;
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
   * mirror in group.preferred_chip_id). Returns the resulting plan.
   */
  async recalculate(accountId: string): Promise<GroupAssignmentResult[]> {
    const groups = await this.loadEligible(accountId);

    // Plan = incremental least-loaded.
    const assignmentPlan = plan(groups);

    // Persist group_assignment + mirror.
    await withAccount(
      accountId,
      async (tx) => {
        for (const r of assignmentPlan) {
          await tx.groupAssignment.upsert({
            where: { groupId: r.groupId },
            update: {
              preferredChipId: r.preferred,
              fallbackChipId: r.fallback,
              recalculatedAt: new Date(),
            },
            create: {
              groupId: r.groupId,
              preferredChipId: r.preferred,
              fallbackChipId: r.fallback,
            },
          });
          await tx.group.update({
            where: { id: r.groupId },
            data: { preferredChipId: r.preferred },
          });
        }
      },
      this.db,
    );

    return assignmentPlan.map((r) => ({
      groupId: r.groupId as GroupId,
      preferred: (r.preferred as ChipId) ?? null,
      fallback: (r.fallback as ChipId) ?? null,
    }));
  }

  /**
   * Lanes a chip can serve NOW. Returns the active groups where this chip is EITHER
   * the stored `preferred` OR the `fallback` while the preferred is DOWN
   * (disabled, missing, or its session not `open`). FAILOVER: a fallback chip
   * covers temporarily for a downed preferred WITHOUT mutating the stored
   * `preferred_chip_id` (stability — the preferred resumes on recovery; a
   * long-downtime reassignment is a separate scheduler, deliberately not here).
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
          LEFT JOIN chip pref ON pref.id = ga.preferred_chip_id
          WHERE g.account_id = ${accountId}
            -- canonical dispatch-target rule (state+membership+enabled); see
            -- @divulga/contracts groups.ts (sqlGroupEligible).
            AND ${Prisma.raw(sqlGroupEligible("g"))}
            AND (
              ga.preferred_chip_id = ${chipId}
              OR (
                ga.fallback_chip_id = ${chipId}
                AND (
                  pref.id IS NULL
                  OR pref.session_state <> 'open'::"SessionState"
                  OR pref.state <> 'active'::"LifecycleState"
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
            preferredChipId: true,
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
          currentPreferred: g.preferredChipId,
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
 * preferred chip (least-loaded, stable) + picks a fallback. Load = sum of the
 * volume of the groups already assigned to that chip.
 */
export function plan(groups: EligibleGroup[]): Array<{
  groupId: string;
  preferred: string | null;
  fallback: string | null;
}> {
  const load = new Map<string, number>();
  const result: Array<{ groupId: string; preferred: string | null; fallback: string | null }> = [];

  // 1. FORCED first (single candidate) — they fix the base load.
  const forced = groups.filter((g) => g.candidates.length === 1);
  const rest = groups.filter((g) => g.candidates.length !== 1);

  for (const g of forced) {
    const chip = g.candidates[0]!;
    load.set(chip, (load.get(chip) ?? 0) + g.volume);
    result.push({
      groupId: g.groupId,
      preferred: chip,
      fallback: null, // single candidate → no fallback
    });
  }

  // 2. REST least-loaded, processing HIGHEST-volume groups first (stable greedy
  //    bin-packing). Load tie → keeps the current assignment (stability).
  const sortedRest = [...rest].sort((a, b) => b.volume - a.volume);
  for (const g of sortedRest) {
    if (g.candidates.length === 0) {
      result.push({ groupId: g.groupId, preferred: null, fallback: null });
      continue;
    }
    // Pick the lowest-load candidate; tie → the current one, else the 1st.
    const sorted = [...g.candidates].sort((c1, c2) => {
      const d = (load.get(c1) ?? 0) - (load.get(c2) ?? 0);
      if (d !== 0) return d;
      // stability: the current preferred wins the tiebreak.
      if (c1 === g.currentPreferred) return -1;
      if (c2 === g.currentPreferred) return 1;
      return c1 < c2 ? -1 : 1;
    });
    const preferred = sorted[0]!;
    const fallback = sorted[1] ?? null;
    load.set(preferred, (load.get(preferred) ?? 0) + g.volume);
    result.push({ groupId: g.groupId, preferred, fallback });
  }

  return result;
}
