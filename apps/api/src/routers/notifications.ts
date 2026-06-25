// @divulga/api — NOTIFICATIONS router.
//
// 03-api-contratos §8. In-app system (locked scope): list/mark-read + badge.
// Delegates ALL the work to @divulga/domain's ALREADY-DONE module
// (notifications), using ctx.notificationsDeps (db + the process hub).
//
//   list        → list(deps, accountId, { read?, cursor?, limit? }).
//   unreadCount → countUnread(deps, accountId)               → the bell badge.
//   read        → markRead(deps, accountId, id).
//   readAll     → markAllRead(deps, accountId)               → zeroes the badge.
//
// REALTIME: SSE /stream/notificacoes ALREADY FUNCTIONAL in the foundation (the
// domain hub). The hub (onNotification) is wired to SSE: emitting/marking here
// propagates live with no extra work (markRead/markAllRead emit on the hub
// internally).
//
// GENERAL RULES (mirrored from the contracts):
//  - account_id NEVER comes from the input — it comes from ctx.accountId
//    (single-workspace).
//  - paginated lists → { items, nextCursor } (keyset by createdAt/id desc).

import { z } from "zod";

import {
  list,
  countUnread,
  markRead,
  markAllRead,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const listInput = z
  .object({
    read: z.boolean().optional(),
    cursor: z.string().uuid().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .optional();

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const notificationsRouter = router({
  // ── LIST (cursor + read filter) ─────────────────────────────────────────────
  list: publicProcedure.input(listInput).query(async ({ ctx, input }) => {
    const r = await list(ctx.notificationsDeps, ctx.accountId, {
      read: input?.read,
      cursor: input?.cursor,
      limit: input?.limit,
    });
    return {
      items: r.items,
      nextCursor: r.nextCursor ?? undefined,
    };
  }),

  // ── UNREAD-COUNT (the bell badge) ───────────────────────────────────────────
  unreadCount: publicProcedure.query(async ({ ctx }) => {
    const total = await countUnread(ctx.notificationsDeps, ctx.accountId);
    return { total };
  }),

  // ── READ (marks one; propagates on the hub → SSE) ───────────────────────────
  read: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const marked = await markRead(ctx.notificationsDeps, ctx.accountId, input.id);
      return { marked };
    }),

  // ── READ-ALL (zeroes the badge; propagates on the hub → SSE) ────────────────
  readAll: publicProcedure.mutation(async ({ ctx }) => {
    const marked = await markAllRead(ctx.notificationsDeps, ctx.accountId);
    return { marked };
  }),
});
