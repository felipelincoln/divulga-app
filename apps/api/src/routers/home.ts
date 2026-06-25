// @divulga/api — HOME: home screen summary.
//
// Three aggregated numbers under withAccount (per-account RLS):
//  - connected chips (open WhatsApp session),
//  - active covered groups (state=active + participant membership),
//  - total members (sum of the membersCount of the active covered groups).
// The membersCount is the discovery snapshot (reconcileMembership).

import { withAccount } from "@divulga/db";

import { router, publicProcedure } from "../trpc.js";

export const homeRouter = router({
  summary: publicProcedure.query(async ({ ctx }) => {
    return withAccount(
      ctx.accountId,
      async (tx) => {
        const [connectedChips, groupsAgg] = await Promise.all([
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
        ]);
        return {
          connectedChips,
          activeCoveredGroups: groupsAgg._count._all,
          totalMembers: groupsAgg._sum.membersCount ?? 0,
        };
      },
      ctx.db,
    );
  }),
});
