// @divulga/api — CAMPAIGNS router (EXEMPLAR).
//
// 03-api-contratos §1. Shows the complete PATTERN for the next phase's agents to
// copy: CRUD (list/get/create/update/archive) + lifecycle (pause/resume) +
// paste ingestion (links) + log + batches + the 2 control actions (force
// [Idempotency-Key] + revert [Idempotency-Key, idempotent per batch_id]).
//
// GENERAL RULES mirrored from the contracts:
//  - account_id NEVER comes from the input — derived from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS).
//  - paginated lists → { items, nextCursor } (keyset).
//  - DELETE = archive (soft); NEVER hard-delete (06-ciclo-vida).
//  - links → report-per-line (never all-or-nothing): 3 resolution outcomes.
//
// The force/revert actions use `externalEffectProcedure` (Idempotency-Key
// required). The actual RESOLUTION/ASSEMBLY of the forced job and the
// queue/transport hooks of revert are runtime from the producer/controls fronts:
// marked // WIRE-RUNTIME, with the skeleton already in the contract's shape.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";
import { revert as revertDomain } from "@divulga/domain";

import { router, publicProcedure, externalEffectProcedure } from "../trpc.js";
import { triggerPaste, revertDeps, forceLink } from "../trigger.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const campaignStatus = z.enum(["draft", "active", "paused", "archived"]);

const previewInput = z
  .object({
    title: z.boolean().optional(),
    description: z.boolean().optional(),
    image: z.enum(["original", "landscape"]).optional(),
    backgroundColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    mode: z.enum(["card", "media"]).optional(),
  })
  .optional();

const createCampaignInput = z.object({
  name: z.string().min(1),
  templateId: z.string().uuid().optional(),
  couponId: z.string().uuid().optional(),
  source: z.enum(["entry_group", "paste"]).optional(),
  sourceConfig: z.record(z.unknown()).optional(),
  targetGroupIds: z.array(z.string().uuid()).optional(),
  window: z.object({ start: z.string(), end: z.string() }).optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  intervalMs: z.number().int().positive().optional(),
  cooldownDurationOverrideMs: z.number().int().positive().optional(),
  convertAffiliate: z.boolean().optional(),
  preview: previewInput,
});

const editCampaignInput = createCampaignInput.partial().extend({
  id: z.string().uuid(),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Applies the preview fields (flattened in the table schema). */
function previewFields(p?: z.infer<typeof previewInput>) {
  if (!p) return {};
  return {
    ...(p.title !== undefined && { previewTitle: p.title }),
    ...(p.description !== undefined && { previewDescription: p.description }),
    ...(p.image !== undefined && { previewImage: p.image }),
    ...(p.backgroundColor !== undefined && { previewBackgroundColor: p.backgroundColor }),
    ...(p.mode !== undefined && { previewMode: p.mode }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const campaignsRouter = router({
  // ── LIST ────────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.extend({ status: campaignStatus.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.findMany({
            where: {
              accountId: ctx.accountId,
              state: { not: "archived" },
              ...(input?.status ? { status: input.status } : {}),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return {
        items,
        nextCursor: hasMore ? items[items.length - 1]!.id : undefined,
      };
    }),

  // ── DETAIL (+ summarized log) ───────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.findUnique({
            where: { id: input.id },
            include: { groups: true, template: true, coupon: true },
          }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "campanha não encontrada" });
      return c;
    }),

  // ── CREATE ──────────────────────────────────────────────────────────────────
  create: publicProcedure
    .input(createCampaignInput)
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.create({
            data: {
              accountId: ctx.accountId,
              name: input.name,
              templateId: input.templateId,
              couponId: input.couponId,
              source: input.source ?? "entry_group",
              sourceConfig: input.sourceConfig as never,
              window: input.window as never,
              daysOfWeek: input.daysOfWeek ?? [],
              intervalMs: input.intervalMs,
              cooldownDurationOverrideMs: input.cooldownDurationOverrideMs,
              convertAffiliate: input.convertAffiliate ?? false,
              ...previewFields(input.preview),
              ...(input.targetGroupIds && input.targetGroupIds.length > 0
                ? {
                    groups: {
                      create: input.targetGroupIds.map((groupId) => ({ groupId })),
                    },
                  }
                : {}),
            },
          }),
        ctx.db,
      );
    }),

  // ── EDIT ────────────────────────────────────────────────────────────────────
  update: publicProcedure
    .input(editCampaignInput)
    .mutation(async ({ ctx, input }) => {
      const { id, targetGroupIds, preview, ...rest } = input;
      return withAccount(
        ctx.accountId,
        async (tx) => {
          // re-sync target groups if present in the input (replaces the set).
          if (targetGroupIds) {
            await tx.campaignGroup.deleteMany({ where: { campaignId: id } });
            if (targetGroupIds.length > 0) {
              await tx.campaignGroup.createMany({
                data: targetGroupIds.map((groupId) => ({ campaignId: id, groupId })),
              });
            }
          }
          return tx.campaign.update({
            where: { id },
            data: {
              ...(rest.name !== undefined && { name: rest.name }),
              ...(rest.templateId !== undefined && { templateId: rest.templateId }),
              ...(rest.couponId !== undefined && { couponId: rest.couponId }),
              ...(rest.source !== undefined && { source: rest.source }),
              ...(rest.sourceConfig !== undefined && { sourceConfig: rest.sourceConfig as never }),
              ...(rest.window !== undefined && { window: rest.window as never }),
              ...(rest.daysOfWeek !== undefined && { daysOfWeek: rest.daysOfWeek }),
              ...(rest.intervalMs !== undefined && { intervalMs: rest.intervalMs }),
              ...(rest.cooldownDurationOverrideMs !== undefined && {
                cooldownDurationOverrideMs: rest.cooldownDurationOverrideMs,
              }),
              ...(rest.convertAffiliate !== undefined && {
                convertAffiliate: rest.convertAffiliate,
              }),
              ...previewFields(preview),
            },
          });
        },
        ctx.db,
      );
    }),

  // ── PAUSE / RESUME (production status) ──────────────────────────────────────
  pause: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.update({ where: { id: input.id }, data: { status: "paused" } }),
        ctx.db,
      );
    }),

  resume: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.update({ where: { id: input.id }, data: { status: "active" } }),
        ctx.db,
      );
    }),

  // ── DELETE = ARCHIVE (soft) ─────────────────────────────────────────────────
  archive: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.update({
            where: { id: input.id },
            data: { state: "archived", status: "archived", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── LINKS (manual ingestion / paste) ────────────────────────────────────────
  // Report-PER-LINE (never all-or-nothing): each link resolves into 1 outcome.
  links: publicProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        links: z.array(z.string().min(1)).min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // C7 — deps resolved PER ACCOUNT inside triggerPaste: the ShopeeClient
      // loads the ACCOUNT's keys (state=active → real affiliate conversion). We do
      // NOT pass ctx.shopee (central-only facade of the request); let the trigger
      // resolve via the account's default deps.
      const resultPerLine: Array<{
        link: string;
        status: "valid" | "invalid" | "store_not_supported" | "resolution_unavailable";
        productId?: string;
        firedGroups?: number;
        reason?: string;
      }> = [];

      for (const link of input.links) {
        try {
          const r = await triggerPaste(ctx.accountId, input.id, link);
          resultPerLine.push({
            link,
            status:
              r.outcome === "resolved"
                ? "valid"
                : r.outcome === "link_invalid"
                  ? "invalid"
                  : "resolution_unavailable",
            productId: r.canonicalProductId,
            firedGroups: r.firedGroups,
            ...(r.outcome !== "resolved" && { reason: r.outcome }),
          });
        } catch (err) {
          resultPerLine.push({
            link,
            status: "resolution_unavailable",
            reason: err instanceof Error ? err.message : "error",
          });
        }
      }
      return { resultPerLine };
    }),

  // ── LOG (status per posted link) ────────────────────────────────────────────
  log: publicProcedure
    .input(z.object({ id: z.string().uuid() }).merge(cursorInput))
    .query(async ({ ctx, input }) => {
      const limit = input.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaignLinkStatus.findMany({
            where: { accountId: ctx.accountId, campaignId: input.id },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return {
        items: items.map((r) => ({
          linkId: r.id,
          link: r.rawLink,
          receivedAt: r.createdAt,
          status: r.status,
          reason: r.reason ?? undefined,
          reaction: r.reactionApplied,
          expectedGroups: r.expectedGroups,
          terminalGroups: r.terminalGroups,
        })),
        nextCursor: hasMore ? items[items.length - 1]!.id : undefined,
      };
    }),

  // ── BATCHES (running batches, for revert) ───────────────────────────────────
  // batch_id = campaign_id per campaign blast. Exposes the batches so the revert
  // UI can discover what can be undone. The fine-grained aggregation (state per
  // batch) is queue/producer runtime. WIRE-RUNTIME: for now we derive from the job.
  batches: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      // a campaign's batch_id = the id itself (origin=campaign). We aggregate the
      // jobs by state so the UI knows whether there is anything to revert.
      const aggregate = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.job.groupBy({
            by: ["state"],
            where: { accountId: ctx.accountId, batchId: input.id },
            _count: { _all: true },
          }),
        ctx.db,
      );
      const perState = Object.fromEntries(
        aggregate.map((a) => [a.state, a._count._all]),
      );
      return {
        items: [
          {
            batchId: input.id,
            perState,
            revertible: (perState["pending"] ?? 0) > 0 || (perState["delivered"] ?? 0) > 0,
          },
        ],
      };
    }),

  // ── FORCE (Idempotency-Key required; campaign only) ─────────────────────────
  // 03-api §1 Force: body { link|link_id, grupos_ids? }. Override per (product×
  // group), idempotent per idempotency_key. `forceLink` (trigger.ts) resolves the
  // link→product (account's Shopee), loads the snapshot, assembles the `post` per
  // group and calls the domain `force` (forced reservation + audit + block-by-
  // original-in-flight). The relay deposits the forced jobs into the queue.
  force: externalEffectProcedure
    .input(
      z.object({
        id: z.string().uuid(), // campaignId
        link: z.string().min(1),
        groupIds: z.array(z.string().uuid()).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const r = await forceLink({
        accountId: ctx.accountId,
        campaignId: input.id,
        rawLink: input.link,
        groupIds: input.groupIds,
        idempotencyKey: ctx.idempotencyKey,
        who: "operador",
      });
      if (r.outcome !== "resolved") {
        // invalid link (not a product) or transient resolution unavailable.
        throw new TRPCError({
          code: r.outcome === "link_invalid" ? "BAD_REQUEST" : "TIMEOUT",
          message:
            r.outcome === "link_invalid"
              ? "link não resolve em produto (forçar só vale p/ produto da campanha)"
              : "resolução do produto indisponível agora — tente de novo",
        });
      }
      return {
        canonicalProductId: r.canonicalProductId,
        forced: r.forced,
        blocked: r.blocked,
        items: r.items,
      };
    }),

  // ── REVERT (per batch_id; Idempotency-Key; idempotent per batch_id) ─────────
  // batch_id = campaign_id. Domain `revert` joins cancel (not-dispatched) +
  // revoke (sent) + revoke-on-confirm (in flight). The live hooks (queue.cancel +
  // transportByChip) come from the orchestration via `controlsRuntimeForAccount` —
  // in all-in-one (api+workers in the same process) it ACTUALLY WORKS.
  revert: externalEffectProcedure
    .input(z.object({ batchId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const deps = revertDeps(ctx);
      const r = await revertDomain(deps, ctx.accountId, input.batchId);
      return r;
    }),
});
