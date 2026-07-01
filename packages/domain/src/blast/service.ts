// BLAST STORE — the single OWNER of the blast + blast_group tables (record
// lifecycle + read), mirroring campaigns/service.ts (CampaignStore),
// chips/store.ts (ChipStore) and router/crud.ts (InviteLinkStore). The tRPC
// router is a THIN caller.
//
// The quick-blast FAN-OUT engine (producers/blast.ts) is a SEPARATE runtime
// concern (validate/reserve/persist the job). It OWNS the `job` write, but routes
// the blast + blast_group writes through THIS module's seams so those two tables
// have a single writer. Job READS (per-group status, including still-pending
// groups) belong to the queue engine (owner of `job`) and are INJECTED into
// getBlast rather than read here.

import type { PrismaClient, Prisma } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";

/** Per-group job status for a blast — supplied by the queue engine (job owner). */
export type BlastJobStatus = {
  groupId: string;
  state: "pending" | "cancelled" | "delivered" | "not_delivered";
  terminalReason: string | null;
};
export type BlastJobStatusReader = (
  accountId: string,
  batchId: string,
) => Promise<BlastJobStatus[]>;

export interface BlastListItem {
  blastId: string;
  message: string;
  /** BlastStatus: sending | completed | partial | failed. */
  state: string;
  totalGroups: number;
  createdAt: Date;
}

export interface BlastStatusView {
  blastId: string;
  message: string;
  state: string;
  progress: { n: number; m: number };
  byGroup: Array<{
    groupId: string;
    status: "delivered" | "not_delivered" | "pending";
    reason?: string;
  }>;
}

// ── Reads (the router's thin-caller surface) ──────────────────────────────────

/** Paginated blast history (keyset by blastId). Owns blast + blast_group (_count). */
export async function listBlasts(
  accountId: string,
  opts: { limit?: number; cursor?: string } = {},
  client: PrismaClient = prismaSingleton,
): Promise<{ items: BlastListItem[]; nextCursor?: string }> {
  const limit = opts.limit ?? 50;
  return withAccount(
    accountId,
    async (tx) => {
      const rows = await tx.blast.findMany({
        where: { accountId },
        orderBy: [{ createdAt: "desc" }, { blastId: "desc" }],
        take: limit + 1,
        ...(opts.cursor ? { cursor: { blastId: opts.cursor }, skip: 1 } : {}),
        include: { _count: { select: { groups: true } } },
      });
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const items: BlastListItem[] = page.map((d) => ({
        blastId: d.blastId,
        message: d.message,
        state: d.aggregateStatus,
        totalGroups: d._count.groups,
        createdAt: d.createdAt,
      }));
      return { items, nextCursor: hasMore ? items[items.length - 1]!.blastId : undefined };
    },
    client,
  );
}

/** JobState → the contract's per-group blast status. PURE. */
export function blastStatusPerGroup(
  state: BlastJobStatus["state"],
): "delivered" | "not_delivered" | "pending" {
  if (state === "delivered") return "delivered";
  if (state === "not_delivered" || state === "cancelled") return "not_delivered";
  // pending → group still waiting = not-yet-deliverable (disparo-rapido.md).
  return "pending";
}

/**
 * Aggregated blast status: the blast record (owned here) composed with the
 * per-group job status (from the injected queue reader) → { state, progress:{n,m},
 * byGroup }. `n` = terminal jobs; `m` = total groups. null when the blast is missing.
 */
export async function getBlast(
  accountId: string,
  blastId: string,
  deps: { db?: PrismaClient; jobStatuses: BlastJobStatusReader },
): Promise<BlastStatusView | null> {
  const client = deps.db ?? prismaSingleton;
  const record = await withAccount(
    accountId,
    (tx) => tx.blast.findUnique({ where: { blastId } }),
    client,
  );
  if (!record) return null;

  const jobs = await deps.jobStatuses(accountId, blastId);
  const byGroup = jobs.map((j) => ({
    groupId: j.groupId,
    status: blastStatusPerGroup(j.state),
    ...(j.terminalReason ? { reason: j.terminalReason } : {}),
  }));
  const m = byGroup.length;
  const n = jobs.filter((j) => j.state !== "pending").length;
  return {
    blastId: record.blastId,
    message: record.message,
    state: record.aggregateStatus,
    progress: { n, m },
    byGroup,
  };
}

// ── Write seams (called by the fan-out engine, producers/blast.ts) ────────────

/** Inserts the blast record (idempotent per blastId). Single writer of `blast`. */
export async function insertBlastRecord(
  tx: Prisma.TransactionClient,
  args: { blastId: string; accountId: string; message: string; now: Date },
): Promise<void> {
  await tx.blast.createMany({
    data: [
      {
        blastId: args.blastId,
        accountId: args.accountId,
        message: args.message,
        aggregateStatus: "sending",
        createdAt: args.now,
      },
    ],
    skipDuplicates: true,
  });
}

/** Inserts one blast_group association (idempotent). Single writer of `blast_group`. */
export async function insertBlastGroup(
  tx: Prisma.TransactionClient,
  blastId: string,
  groupId: string,
): Promise<void> {
  await tx.blastGroup.createMany({
    data: [{ blastId, groupId }],
    skipDuplicates: true,
  });
}

/**
 * The eligible subset of the requested group ids on STATE grounds (state=active,
 * membership=active, enabled) — byte-identical to the predicate reserveBlast JOINs
 * (sqlGroupEligible). Filtering at produce time removes the group-STATE class of
 * un-claimable jobs (which would sit `pending` forever, keeping `m` unreachable so
 * aggregateStatus sticks on `sending`). It does NOT cover COVERAGE: an eligible
 * group with no chip covering it is still un-claimable and stays pending until
 * coverage/cancellation (by-design honest-quorum, same as campaigns).
 */
export async function eligibleBlastGroups(
  tx: Prisma.TransactionClient,
  accountId: string,
  groupIds: readonly string[],
): Promise<Set<string>> {
  if (groupIds.length === 0) return new Set();
  const rows = await tx.group.findMany({
    where: {
      accountId,
      id: { in: [...groupIds] },
      state: "active",
      membership: "active",
      enabled: true,
    },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}
