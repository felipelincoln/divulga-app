// @divulga/api — INÍCIO: resumo da tela inicial.
//
// Três números agregados sob withConta (RLS por conta):
//  - chips conectados (sessão WhatsApp aberta),
//  - grupos cobertos ativos (estado=ativo + membership participante),
//  - total de membros (soma do membros_count dos grupos cobertos ativos).
// O membros_count é o snapshot do discovery (reconciliarMembership).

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
