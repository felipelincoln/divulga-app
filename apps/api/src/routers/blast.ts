// @divulga/api — QUICK BLAST router (producer 2; web, raw msg).
//
// 03-api-contratos §2. THIN caller: the blast + blast_group tables are owned by
// BlastStore (@divulga/domain — listBlasts/getBlast/seams); the `job` status read
// belongs to the queue engine (jobStatusesByBatch). This router only validates,
// maps domain errors, and composes:
//   create   → externalEffectProcedure (Idempotency-Key = blast_id). Validates
//              { message (non-empty or media), groupIds (≥1), media? }; delegates to
//              triggerQuickBlast. InvalidBlastError → BAD_REQUEST (422-like).
//   list     → BlastStore.listBlasts (paginated history { items, nextCursor }).
//   get      → BlastStore.getBlast ({ state, progress:{n,m}, byGroup[] }).
//   revert   → same contract as campaigns.revert (batch_id = blast_id).
//   REALTIME → SSE /stream/disparos/:id already exists in the foundation (sse.ts).
//
// GENERAL RULES (mirrored from the contracts):
//  - account_id NEVER comes from the input — it comes from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS) — inside the store.
//  - paginated lists → { items, nextCursor } (keyset).
//
// blast_id = idempotency-key (generated ON THE CLIENT before the 1st POST). REAL
// idempotency (effect dedup) is guaranteed in the domain (blastQuick is a no-op on
// replay); here the edge only enforces the key's presence (externalEffect) and
// uses it as the blastId.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import {
  listBlasts,
  getBlast,
  revert as revertDomain,
  InvalidBlastError,
} from "@divulga/domain";
import { jobStatusesByBatch } from "@divulga/queue";

import { router, publicProcedure, externalEffectProcedure } from "../trpc.js";
import { triggerQuickBlast, defaultDeps, revertDeps } from "../trigger.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const mediaInput = z.object({
  type: z.enum(["image", "video", "document"]),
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

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const blastRouter = router({
  // ── CREATE (quick blast; Idempotency-Key = blast_id) ────────────────────────
  // 202 { blastId, totalGroups, accepted, skipped }. Validation on submit:
  // non-empty msg (or media) + ≥1 group; ineligible groups are dropped (`skipped`)
  // and, if NONE is eligible, InvalidBlastError → BAD_REQUEST (no job is born).
  create: externalEffectProcedure
    .input(createBlastInput)
    .mutation(async ({ ctx, input }) => {
      const deps = defaultDeps(ctx.shopee);
      try {
        const { accepted, skipped } = await triggerQuickBlast(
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
          // dispatchable groups only (ineligible ones were dropped).
          totalGroups: input.groupIds.length - skipped.length,
          accepted,
          skipped,
        };
      } catch (err) {
        if (err instanceof InvalidBlastError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  // ── LIST (paginated history) — delegated to BlastStore ──────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(({ ctx, input }) =>
      listBlasts(
        ctx.accountId,
        { limit: input?.limit ?? 50, ...(input?.cursor ? { cursor: input.cursor } : {}) },
        ctx.db,
      ),
    ),

  // ── GET (aggregated status: sending N/M + byGroup) — delegated ──────────────
  // BlastStore.getBlast composes the blast record (its own) with the per-group job
  // status (queue engine's jobStatusesByBatch). NOT_FOUND when the blast is missing.
  get: publicProcedure
    .input(z.object({ blastId: z.string() }))
    .query(async ({ ctx, input }) => {
      const view = await getBlast(ctx.accountId, input.blastId, {
        db: ctx.db,
        jobStatuses: (accountId, batchId) => jobStatusesByBatch(accountId, batchId, ctx.db),
      });
      if (!view)
        throw new TRPCError({ code: "NOT_FOUND", message: "disparo não encontrado" });
      return view;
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
