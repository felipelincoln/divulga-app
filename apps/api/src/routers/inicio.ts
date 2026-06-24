// @divulga/api — INÍCIO: resumo da tela inicial.
//
// Três números agregados sob withConta (RLS por conta):
//  - chips conectados (sessão WhatsApp aberta),
//  - grupos cobertos ativos (estado=ativo + membership participante),
//  - total de membros (soma do membros_count dos grupos cobertos ativos).
// O membros_count é o snapshot do discovery (reconciliarMembership).

import { withConta } from "@divulga/db";

import { router, publicProcedure } from "../trpc.js";

export const inicioRouter = router({
  resumo: publicProcedure.query(async ({ ctx }) => {
    return withConta(
      ctx.contaId,
      async (tx) => {
        const [chipsConectados, gruposAg] = await Promise.all([
          tx.chip.count({
            where: { contaId: ctx.contaId, estadoSessao: "aberto" },
          }),
          tx.grupo.aggregate({
            where: {
              contaId: ctx.contaId,
              estado: "ativo",
              membership: { in: ["ativo", "curado", "cheio"] },
            },
            _count: { _all: true },
            _sum: { membrosCount: true },
          }),
        ]);
        return {
          chipsConectados,
          gruposCobertosAtivos: gruposAg._count._all,
          totalMembros: gruposAg._sum.membrosCount ?? 0,
        };
      },
      ctx.db,
    );
  }),
});
