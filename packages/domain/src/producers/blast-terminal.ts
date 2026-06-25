// PRODUCERS — TERMINAL CLOSE of the QUICK BLAST (aggregation by batch_id).
//
// PURE/testable logic that the runtime handler (apps/workers startBlastFeedback)
// invokes on each TerminalFeedback with origin=quick_blast. Sibling of
// `countCampaignTerminal`: the blast has NO cooldown/reaction in the entry group
// (status lives on the web — disparo-rapido.md §Status), so the close is only the
// aggregation of `blast.aggregateStatus` (sending → completed/partial/failed).
//
// Honest QUORUM: the batch only closes when ALL jobs of the batch reach terminal
// (state != pending). An undiscovered group (indefinitely pending) keeps `sending`
// until coverage or cancellation — it does not break the quorum (same as the
// campaign). The aggregation rule mirrors disparo-rapido.md:
//   ✅ completed — all delivered · ⚠️ partial — some yes, others no ·
//   ❌ failed — none received.
//
// RACE-FREE / IDEMPOTENT: N concurrent terminals recompute the aggregate from the
// LIVE state of the jobs (source of truth), and the UPDATE leaves `sending` only
// ONCE (CAS guard `aggregate_status='sending'`). Replay of the same terminal is a
// no-op (already closed → 0 rows).

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

export interface BlastTerminalDeps {
  db: PrismaClient;
  now?: () => Date;
}

/** Aggregate status of the blast (mirrors the BlastStatus enum). */
export type BlastAggregateStatus = "completed" | "partial" | "failed";

interface AggregateRow {
  total: bigint;
  pending: bigint;
  delivered: bigint;
}

/**
 * Decides the aggregate status from the counts. PURE (testable without DB).
 * `null` = still in progress (there are pending → no close; quorum incomplete).
 */
export function decideBlastStatus(c: {
  total: number;
  pending: number;
  delivered: number;
}): BlastAggregateStatus | null {
  if (c.total === 0) return null; // no jobs: nothing to close.
  if (c.pending > 0) return null; // quorum incomplete → stays `sending`.
  if (c.delivered === 0) return "failed"; // none received.
  if (c.delivered === c.total) return "completed"; // all delivered.
  return "partial"; // some yes, others no.
}

/**
 * Counts a quick-blast terminal: recomputes the aggregate of the batch's jobs and
 * CLOSES `aggregateStatus` (monotonic) when the quorum is complete. Idempotent:
 * while there are pending it doesn't close; CAS on `sending` ensures that only ONE
 * terminal — the last — effects the transition. Returns the status fixed now (for
 * the edge to publish) or `null` if still in progress / already closed.
 */
export async function countBlastTerminal(
  deps: BlastTerminalDeps,
  args: { accountId: string; blastId: string },
): Promise<BlastAggregateStatus | null> {
  const now = (deps.now ?? (() => new Date()))();

  return withAccount(
    args.accountId,
    async (tx) => {
      // LIVE count of the batch's jobs (batch_id = blast_id).
      const [row] = await tx.$queryRaw<AggregateRow[]>`
        SELECT
          COUNT(*)                                            AS total,
          COUNT(*) FILTER (WHERE state = 'pending')         AS pending,
          COUNT(*) FILTER (WHERE state = 'delivered')         AS delivered
        FROM job
        WHERE account_id = ${args.accountId} AND batch_id = ${args.blastId}
      `;
      if (!row) return null;

      const status = decideBlastStatus({
        total: Number(row.total),
        pending: Number(row.pending),
        delivered: Number(row.delivered),
      });
      if (!status) return null; // still in progress.

      // Monotonic CAS: leaves `sending` only ONCE.
      const upd = await tx.$executeRaw`
        UPDATE blast
        SET aggregate_status = ${status}::"BlastStatus",
            updated_at = ${now}
        WHERE blast_id = ${args.blastId}
          AND aggregate_status = 'sending'
      `;
      return upd > 0 ? status : null; // 0 = already closed (idempotent).
    },
    deps.db,
  );
}
