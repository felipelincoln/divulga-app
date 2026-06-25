// PRODUCERS — CAMPAIGN TERMINAL CLOSE (aggregation + reservation cycle).
//
// PURE/testable logic that the runtime handler (apps/workers startCampaignFeedback)
// invokes on every source=campaign TerminalFeedback. Two idempotent transitions,
// both race-free CAS (atomic UPDATE in Postgres):
//
//   §1 countCampaignTerminal      — increments terminals (+delivered) on the
//      campaign_link_status row and CLOSES monotonically (✅/⚠️/❌) when all finish.
//   §2 resolveTerminalReservation — reservation_cooldown attempt → definitive
//      (delivered, holds the cycle) | released (not delivered, retryable in the cycle).
//
// RACE-FREE: N concurrent terminals (several chips) increment the SAME row; the
// `+1` is atomic and the close only fires when terminals === expected, with a
// `applied_reaction='hourglass'` guard (CAS) ensuring EXACTLY one terminal — the
// last — makes the transition. Replay of the same job_id is a no-op (the terminal
// is emitted only once per job; tombstone on the queue).

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

import type { FinalReaction } from "./link-status.js";

export interface CampaignTerminalDeps {
  db: PrismaClient;
  now?: () => Date;
}

/**
 * §2 — resolves the cooldown reservation cycle at the terminal, matching by job_id.
 *
 *  - delivered     → `definitive`: the cooldown holds the cycle (does not re-blast
 *    the product in that group until the next cycle).
 *  - not delivered → `released`: frees it to retry in the SAME cycle (the pipeline
 *    re-reserves via ON CONFLICT DO UPDATE when state='released').
 *
 * CAS `state='attempt'`: idempotent — a replay/duplicate terminal does not regress
 * a definitive/released.
 */
export async function resolveTerminalReservation(
  deps: CampaignTerminalDeps,
  args: { accountId: string; jobId: string; delivered: boolean },
): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  const newItem = args.delivered ? "definitive" : "released";
  await withAccount(
    args.accountId,
    (tx) => tx.$executeRaw`
      UPDATE reservation_cooldown
      SET state = ${newItem}::"CooldownReservationState",
          updated_at = ${now}
      WHERE account_id = ${args.accountId}
        AND job_id = ${args.jobId}
        AND state = 'attempt'
    `,
    deps.db,
  );
}

/**
 * §1 — counts ONE terminal on the campaign_link_status row and closes when all
 * finish. Returns `{ closed }` = the final reaction applied NOW (for the edge to
 * react on WhatsApp) or `null` if terminals are still pending / it already closed.
 *
 * Order (1 TX):
 *  (1) atomic increment +1 terminal (+1 delivered if applicable) while the row is
 *      `in_progress`. Returns expected/terminal/delivered + id.
 *  (2) if terminals === expected → close monotonically with a CAS on hourglass:
 *        delivered === expected → ✅ completed
 *        delivered === 0        → ❌ not_blasted
 *        otherwise              → ⚠️ partial
 */
export async function countCampaignTerminal(
  deps: CampaignTerminalDeps,
  args: {
    accountId: string;
    campaignId: string;
    canonicalProductId: string;
    cycle: bigint;
    delivered: boolean;
  },
): Promise<{ closed: FinalReaction | null }> {
  const now = (deps.now ?? (() => new Date()))();
  return withAccount(
    args.accountId,
    async (tx) => {
      // (1) atomic increment — only while the row is open (in_progress).
      const incr = await tx.$queryRaw<
        { id: string; expected_groups: number; terminal_groups: number; delivered_groups: number }[]
      >`
        UPDATE campaign_link_status
        SET terminal_groups = terminal_groups + 1,
            delivered_groups = delivered_groups + (CASE WHEN ${args.delivered} THEN 1 ELSE 0 END),
            updated_at = ${now}
        WHERE campaign_id = ${args.campaignId}
          AND canonical_product_id = ${args.canonicalProductId}
          AND cooldown_cycle = ${args.cycle}
          AND status = 'in_progress'
        RETURNING id, expected_groups, terminal_groups, delivered_groups
      `;
      const row = incr[0];
      if (!row) return { closed: null }; // nonexistent row / already closed.

      // Still missing terminals → stays ⌛.
      if (row.terminal_groups < row.expected_groups) return { closed: null };

      // (2) last terminal: closes monotonically (CAS on hourglass).
      const reaction: FinalReaction =
        row.delivered_groups >= row.expected_groups
          ? "check"
          : row.delivered_groups === 0
            ? "x"
            : "warn";
      const status =
        reaction === "check" ? "completed" : reaction === "x" ? "not_blasted" : "partial";
      const reason =
        reaction === "check"
          ? null
          : reaction === "x"
            ? "nenhum grupo entregou"
            : "parte dos grupos entregou";

      const closed = await tx.$executeRaw`
        UPDATE campaign_link_status
        SET status = ${status}::"LinkStatus",
            applied_reaction = ${reaction}::"ReactionApplied",
            reason = ${reason},
            updated_at = ${now}
        WHERE id = ${row.id}
          AND applied_reaction = 'hourglass'
      `;
      return { closed: closed > 0 ? reaction : null };
    },
    deps.db,
  );
}
