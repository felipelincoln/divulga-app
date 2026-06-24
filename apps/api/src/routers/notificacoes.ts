// @divulga/api — router NOTIFICAÇÕES.
//
// 03-api-contratos §8. Sistema in-app (escopo travado): listar/marcar lido +
// badge. Delega TODO o trabalho ao módulo JÁ PRONTO de @divulga/domain
// (notificacoes), usando ctx.notificacoesDeps (db + hub do processo).
//
//   list        → listar(deps, contaId, { lida?, cursor?, limite? }).
//   unreadCount → contarNaoLidas(deps, contaId)              → badge do sino.
//   read        → marcarLida(deps, contaId, id).
//   readAll     → marcarTodasLidas(deps, contaId)            → zera o badge.
//
// REALTIME: SSE /stream/notificacoes JÁ FUNCIONAL na fundação (hub do domínio).
// O hub (onNotificacao) está fiado ao SSE: emitir/marcar aqui propaga ao vivo
// sem trabalho extra (marcarLida/marcarTodasLidas emitem no hub internamente).
//
// REGRAS GERAIS (espelhadas dos contratos):
//  - conta_id NUNCA vem do input — sai de ctx.contaId (single-workspace).
//  - listas paginadas → { items, nextCursor } (keyset por criadoEm/id desc).

import { z } from "zod";

import {
  listar,
  contarNaoLidas,
  marcarLida,
  marcarTodasLidas,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const listInput = z
  .object({
    lida: z.boolean().optional(),
    cursor: z.string().uuid().optional(),
    limite: z.number().int().min(1).max(200).optional(),
  })
  .optional();

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const notificacoesRouter = router({
  // ── LISTA (cursor + filtro lida) ────────────────────────────────────────────
  list: publicProcedure.input(listInput).query(async ({ ctx, input }) => {
    const r = await listar(ctx.notificacoesDeps, ctx.contaId, {
      lida: input?.lida,
      cursor: input?.cursor,
      limite: input?.limite,
    });
    return {
      items: r.itens,
      nextCursor: r.proximoCursor ?? undefined,
    };
  }),

  // ── UNREAD-COUNT (badge do sino) ────────────────────────────────────────────
  unreadCount: publicProcedure.query(async ({ ctx }) => {
    const total = await contarNaoLidas(ctx.notificacoesDeps, ctx.contaId);
    return { total };
  }),

  // ── READ (marca uma; propaga no hub → SSE) ──────────────────────────────────
  read: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const marcada = await marcarLida(ctx.notificacoesDeps, ctx.contaId, input.id);
      return { marcada };
    }),

  // ── READ-ALL (zera o badge; propaga no hub → SSE) ───────────────────────────
  readAll: publicProcedure.mutation(async ({ ctx }) => {
    const marcadas = await marcarTodasLidas(ctx.notificacoesDeps, ctx.contaId);
    return { marcadas };
  }),
});
