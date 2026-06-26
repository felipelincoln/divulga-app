// @divulga/api — HOME: home screen summary + chip activity.
//
// Aggregated numbers under withAccount (per-account RLS):
//  - connected chips (open WhatsApp session),
//  - active covered groups (state=active + participant membership),
//  - total members (sum of the membersCount of the active covered groups),
//  - derived stats: sends today, groups-per-chip, members-per-group.
// The membersCount is the discovery snapshot (reconcileMembership).

import { withAccount, Prisma } from "@divulga/db";
import { dayInTz } from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

/** The account timezone (fallback America/Sao_Paulo) — used for "today". */
async function accountTz(
  tx: Prisma.TransactionClient,
  accountId: string,
): Promise<string> {
  const account = await tx.account.findUnique({
    where: { id: accountId },
    select: { timezone: true },
  });
  return account?.timezone ?? "America/Sao_Paulo";
}

export const homeRouter = router({
  summary: publicProcedure.query(async ({ ctx }) => {
    return withAccount(
      ctx.accountId,
      async (tx) => {
        const tz = await accountTz(tx, ctx.accountId);
        const startOfToday = dayInTz(new Date(), tz);

        const [connectedChips, groupsAgg, coverageCount, sendsToday] =
          await Promise.all([
            tx.chip.count({
              where: { accountId: ctx.accountId, sessionState: "open" },
            }),
            tx.group.aggregate({
              where: {
                accountId: ctx.accountId,
                state: "active",
                membership: { in: ["active", "curated", "full"] },
              },
              _count: { _all: true },
              _sum: { membersCount: true },
            }),
            // Coverage assignments (this chip can send to this group) for chips
            // with an open session — the basis for "groups per connected chip".
            tx.chipGroup.count({
              where: {
                accountId: ctx.accountId,
                chip: { sessionState: "open" },
              },
            }),
            // Sends today = delivered dispatches stamped today (in tz). Same
            // source as the chart, so card-total == chart-total.
            tx.dispatch.count({
              where: {
                accountId: ctx.accountId,
                despachadoEm: { gte: startOfToday },
              },
            }),
          ]);

        const activeCoveredGroups = groupsAgg._count._all;
        const totalMembers = groupsAgg._sum.membersCount ?? 0;

        const groupsPerChip =
          connectedChips > 0 ? Math.round(coverageCount / connectedChips) : 0;
        const membersPerGroup =
          activeCoveredGroups > 0
            ? Math.round(totalMembers / activeCoveredGroups)
            : 0;

        return {
          connectedChips,
          activeCoveredGroups,
          totalMembers,
          sendsToday,
          groupsPerChip,
          membersPerGroup,
        };
      },
      ctx.db,
    );
  }),
});
