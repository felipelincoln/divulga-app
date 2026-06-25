// @divulga/api — QUICK BLAST router (producer 2; web, raw msg).
//
// 03-api-contratos §2. Follows EXACTLY the PATTERN of campanhas.ts:
//   create   → externalEffectProcedure (Idempotency-Key = blast_id). Validates
//              { message (non-empty or media), groupIds (≥1), media? }; delegates to
//              triggerQuickBlast. InvalidBlastError → BAD_REQUEST (422-like).
//   list     → paginated history { items, nextCursor } (keyset).
//   get      → aggregated status { state, progress:{n,m}, byGroup[] }.
//   revert   → same contract as campaigns.revert (batch_id = blast_id).
//   REALTIME → SSE /stream/disparos/:id already exists in the foundation (sse.ts).
//
// GENERAL RULES (mirrored from the contracts):
//  - account_id NEVER comes from the input — it comes from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS).
//  - paginated lists → { items, nextCursor } (keyset).
//
// blast_id = idempotency-key (generated ON THE CLIENT before the 1st POST). REAL
// idempotency (effect dedup) is guaranteed in the domain (blastQuick is a no-op on
// replay); here the edge only enforces the key's presence (externalEffect) and
// uses it as the blastId.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";
import {
  revert as revertDomain,
  InvalidBlastError,
} from "@divulga/domain";

import { router, publicProcedure, externalEffectProcedure } from "../trpc.js";
import { triggerQuickBlast, defaultDeps, revertDeps } from "../trigger.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const mediaInput = z.object({
  type: z.enum(["imagem", "video", "document"]),
  ref: z.string().min(1),
  mimetype: z.string().optional(),
  caption: z.string().optional(),
});

const createBlastInput = z
  .object({
    message: z.string(),
    groupIds: z.array(z.string().uuid()).min(1),
    media: mediaInput.optional(),
  })
  // mirrors the domain validation (non-empty message OR media) at the edge.
  .refine((d) => d.message.trim().length > 0 || d.media !== undefined, {
    message: "mensagem vazia e sem mídia",
    path: ["mensagem"],
  });

// ── Helpers ──────────────────────────────────────────────────────────────────

/** JobState → contract's per-group status (03-api §2). */
function statusPerGroup(
  state: "pending" | "cancelled" | "delivered" | "not_delivered",
): "delivered" | "not_delivered" | "awaiting_coverage" {
  if (state === "delivered") return "delivered";
  if (state === "not_delivered" || state === "cancelled") return "not_delivered";
  // pending → group still waiting = not-yet-deliverable (disparo-rapido.md).
  return "awaiting_coverage";
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const blastRouter = router({
  // ── CREATE (quick blast; Idempotency-Key = blast_id) ────────────────────────
  // 202 { blastId, totalGroups, accepted }. Validation on submit: non-empty msg
  // (or media) + ≥1 group; InvalidBlastError → BAD_REQUEST (no job is born).
  create: externalEffectProcedure
    .input(createBlastInput)
    .mutation(async ({ ctx, input }) => {
      const deps = defaultDeps(ctx.shopee);
      try {
        const { accepted } = await triggerQuickBlast(
          {
            accountId: ctx.accountId as never,
            blastId: ctx.idempotencyKey as never,
            message: input.message,
            groups: input.groupIds as never,
            ...(input.media ? { media: input.media } : {}),
          },
          deps,
        );
        return {
          blastId: ctx.idempotencyKey,
          totalGroups: input.groupIds.length,
          accepted,
        };
      } catch (err) {
        if (err instanceof InvalidBlastError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  // ── LIST (paginated history) ────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.blast.findMany({
            where: { accountId: ctx.accountId },
            orderBy: [{ createdAt: "desc" }, { blastId: "desc" }],
            take: limit + 1,
            ...(input?.cursor
              ? { cursor: { blastId: input.cursor }, skip: 1 }
              : {}),
            include: { _count: { select: { groups: true } } },
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map((d) => ({
        blastId: d.blastId,
        message: d.message,
        state: d.aggregateStatus,
        totalGroups: d._count.groups,
        createdAt: d.createdAt,
      }));
      return {
        items,
        nextCursor: hasMore ? items[items.length - 1]!.blastId : undefined,
      };
    }),

  // ── GET (aggregated status: sending N/M + byGroup) ──────────────────────────
  // 03-api §2: { blastId, message, state, progress:{n,m}, byGroup[] }.
  // n = terminal jobs (delivered|not_delivered|cancelled); m = total groups.
  get: publicProcedure
    .input(z.object({ blastId: z.string() }))
    .query(async ({ ctx, input }) => {
      const d = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.blast.findUnique({
            where: { blastId: input.blastId },
          }),
        ctx.db,
      );
      if (!d)
        throw new TRPCError({ code: "NOT_FOUND", message: "disparo não encontrado" });

      // batch_id = blast_id: the jobs carry the per-group status.
      const jobs = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.job.findMany({
            where: { accountId: ctx.accountId, batchId: input.blastId },
            select: { groupId: true, state: true, terminalReason: true },
          }),
        ctx.db,
      );

      const byGroup = jobs.map((p) => ({
        groupId: p.groupId,
        status: statusPerGroup(p.state),
        ...(p.terminalReason ? { reason: p.terminalReason } : {}),
      }));
      const m = byGroup.length;
      const n = jobs.filter((p) => p.state !== "pending").length;

      return {
        blastId: d.blastId,
        message: d.message,
        state: d.aggregateStatus,
        progress: { n, m },
        byGroup,
      };
    }),

  // ── REVERT (batch_id = blast_id; Idempotency-Key; idempotent per batch) ──────
  // Same contract as campaigns.revert. Force does NOT apply to the quick blast.
  // Live hooks (queue.cancel + transportByChip) come from the orchestration via
  // `runtimeControlesDaConta` (all-in-one): cancels pending AND revokes sent.
  revert: externalEffectProcedure
    .input(z.object({ blastId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // batch_id = blast_id.
      const r = await revertDomain(revertDeps(ctx), ctx.accountId, input.blastId);
      return r;
    }),
});
