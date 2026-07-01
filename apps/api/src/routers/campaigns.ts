// @divulga/api — CAMPAIGNS router (EXEMPLAR).
//
// 03-api-contratos §1. CRUD (list/get/create/update/archive) + lifecycle
// (pause/resume) + paste ingestion (links) + log + per-dispatch log + the 2
// PER-DISPATCH control actions (forceDispatch [Idempotency-Key] + revertDispatch
// [Idempotency-Key, idempotent per job_id]) + a live preview endpoint.
//
// GENERAL RULES mirrored from the contracts:
//  - account_id NEVER comes from the input — derived from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS).
//  - paginated lists → { items, nextCursor } (keyset).
//  - DELETE = archive (soft); NEVER hard-delete (06-ciclo-vida).
//  - links → report-per-line (never all-or-nothing): 3 resolution outcomes.
//
// The force/revert PER-DISPATCH actions use `externalEffectProcedure`
// (Idempotency-Key required). The campaign-redesign replaces the old campaign-
// level `force` (free-text link) + `revert` (whole-batch batchId) with the
// per-dispatch `forceDispatch` / `revertDispatch` that the new web acts on.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { windowSchema } from "@divulga/contracts";
import type { CouponConfig, VariableConfig } from "@divulga/contracts";
import { withAccount } from "@divulga/db";
import {
  listCampaigns,
  getCampaign,
  campaignForEstimate,
  createCampaign,
  updateCampaign,
  pauseCampaign,
  resumeCampaign,
  archiveCampaign,
  CampaignError,
  revertJob as revertJobDomain,
  classifyDispatchAction,
  campaignJobId,
  roundKeyOf,
  reorderRanks,
  buildPost,
  estimateDelivery,
  dispatchesByJobIds,
  PREVIEW_DEFAULT,
  InvalidProductError,
  MalformedTemplateError,
  type ScheduleWindow,
  type DispatchByJob,
  type PreviewConfig,
  type CanonicalProduct,
  type QueueRound,
} from "@divulga/domain";

import { router, publicProcedure, externalEffectProcedure } from "../trpc.js";
import { triggerPaste, forceLink, revertDeps } from "../trigger.js";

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

// The campaign window: the contract's HH:MM (24h) regex on start/end PLUS a
// start ≠ end refine (start > end = a valid OVERNIGHT window, e.g. 22:00–02:00;
// start == end would be ambiguous 0h/24h). A malformed window must fail HERE at
// create/edit — never as a cast exception inside reserveNext's TX. OPTIONAL:
// omitting the window (null/undefined) = 24/7 (the queue runs anytime).
const campaignWindow = windowSchema.refine(
  (w) => w.start !== w.end,
  "janela: início e fim devem ser diferentes",
);

const createCampaignInput = z.object({
  name: z.string().min(1),
  templateBody: z.string().min(1),
  templateValidated: z.boolean().optional(),
  couponId: z.string().uuid().optional(),
  couponV2Ids: z.array(z.string().uuid()).optional(),
  targetGroupIds: z.array(z.string().uuid()).optional(),
  window: campaignWindow.nullish(), // null/undefined = 24/7
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  intervalMs: z.number().int().positive(),
  intervalUnit: z.enum(["seconds", "minutes"]).optional(),
  entryGroupJid: z.string().optional(),
  convertAffiliate: z.boolean().optional(),
  preview: previewInput,
});

const editCampaignInput = createCampaignInput.partial().extend({
  id: z.string().uuid(),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Maps a domain CampaignError to the right TRPCError (keeps API types out of the
 *  store). not_found → NOT_FOUND; the validation guards → BAD_REQUEST. */
function mapCampaignError(e: unknown): never {
  if (e instanceof CampaignError) {
    throw new TRPCError({
      code: e.code === "not_found" ? "NOT_FOUND" : "BAD_REQUEST",
      message: e.message,
    });
  }
  throw e;
}

// FIXED sample product for the live preview (no real product at edit time). A
// believable card "how it'll look on WhatsApp" without any user data.
const SAMPLE_PRODUCT: CanonicalProduct = {
  shopId: 123456,
  itemId: 987654,
  name: "Camiseta Premium Algodão",
  price: 79.9, // reais (assembly works in reais)
  safeImage: "https://exemplo/imagem-produto.jpg",
  // official so `onlyOfficialStore` coupons also show up in the live preview.
  isOfficial: true,
  degraded: false,
};

// Maps a campaign_link_status (LinkStatus + reason + product) to the activity-feed
// display status. `partial` splits into duplicate (all-cooldown) vs partial;
// `not_blasted` splits into no_product (unresolved link) vs no_coverage (resolved but
// no eligible group). `received`/`in_progress` are still awaiting the send terminals.
function activityStatus(
  status: string,
  reason: string | null,
  canonicalProductId: string | null,
): string {
  switch (status) {
    case "completed":
      return "delivered";
    case "partial":
      return reason && reason.includes("cooldown") ? "duplicate" : "partial";
    case "not_blasted":
      return canonicalProductId ? "no_coverage" : "no_product";
    case "no_link":
      return "no_link";
    default:
      return "in_progress"; // received | in_progress
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const campaignsRouter = router({
  // ── LIST ────────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.extend({ status: campaignStatus.optional() }).optional())
    .query(({ ctx, input }) =>
      listCampaigns(
        ctx.accountId,
        { status: input?.status, cursor: input?.cursor, limit: input?.limit },
        ctx.db,
      ),
    ),

  // ── DETAIL (+ summarized log) ───────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await getCampaign(ctx.accountId, input.id, ctx.db);
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "campanha não encontrada" });
      return c;
    }),

  // ── CREATE ──────────────────────────────────────────────────────────────────
  create: publicProcedure
    .input(createCampaignInput)
    .mutation(async ({ ctx, input }) => {
      try {
        return await createCampaign(ctx.accountId, input, ctx.db);
      } catch (e) {
        mapCampaignError(e);
      }
    }),

  // ── EDIT (re-queues the pending queue on cadence change) ────────────────────
  update: publicProcedure
    .input(editCampaignInput)
    .mutation(async ({ ctx, input }) => {
      try {
        return await updateCampaign(ctx.accountId, input, ctx.db);
      } catch (e) {
        mapCampaignError(e);
      }
    }),

  // ── PAUSE / RESUME (production status) ──────────────────────────────────────
  pause: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(({ ctx, input }) => pauseCampaign(ctx.accountId, input.id, ctx.db)),

  resume: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(({ ctx, input }) => resumeCampaign(ctx.accountId, input.id, ctx.db)),

  // ── NEXT DISPATCHES (estimate) ──────────────────────────────────────────────
  // Pure projection of the next `count` rounds from the GCRA gate state
  // (next_allowed_at) + the campaign window/days/interval in the account tz. An
  // APPROXIMATION ("previsto/aproximado") — the real timing also depends on the
  // live queue + INV.A state. Returns [] when unreachable (invalid window etc.).
  nextDispatches: publicProcedure
    .input(z.object({ id: z.string().uuid(), count: z.number().int().min(1).max(50) }))
    .query(async ({ ctx, input }) => {
      const c = await campaignForEstimate(ctx.accountId, input.id, ctx.db);
      if (!c) return [];
      const tz = c.account?.timezone ?? "America/Sao_Paulo";
      const dispatches = estimateDelivery(
        input.count,
        new Date(),
        c.nextAllowedAt ?? null,
        c.window as unknown as ScheduleWindow | null,
        c.daysOfWeek,
        c.intervalMs,
        tz,
      );
      return dispatches ?? [];
    }),

  // ── DELETE = ARCHIVE (soft) ─────────────────────────────────────────────────
  archive: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(({ ctx, input }) => archiveCampaign(ctx.accountId, input.id, ctx.db)),

  // ── LIVE PREVIEW (pure / read-only — for the create form) ───────────────────
  // Renders a sample post on the fly against a FIXED sample product (there is no
  // real product at edit time). Resolves the eligible coupons (couponV2Ids) like
  // the real path and calls the pure `buildPost` (the best applicable one wins).
  // NO writes.
  preview: publicProcedure
    .input(
      z.object({
        templateBody: z.string(),
        couponV2Ids: z.array(z.string().uuid()).optional(),
        preview: previewInput,
      }),
    )
    .query(async ({ ctx, input }) => {
      // account-wide active variables (variable_v2) resolved for real (preview
      // matches the editor's autocomplete). Same source as the snapshot loader.
      const variablesRaw = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.variableV2.findMany({
            where: { accountId: ctx.accountId, archivedAt: null },
          }),
        ctx.db,
      );
      const variables: VariableConfig[] = variablesRaw.map((v) => ({
        name: v.name,
        values: v.values,
      }));

      // resolve the eligible coupons (couponV2) the SAME way the snapshot loader
      // does → CouponConfig[]; assembly picks the best applicable one per product.
      let coupons: CouponConfig[] = [];
      if (input.couponV2Ids && input.couponV2Ids.length > 0) {
        const rows = await withAccount(
          ctx.accountId,
          (tx) =>
            tx.couponV2.findMany({
              where: { id: { in: input.couponV2Ids! }, archivedAt: null },
            }),
          ctx.db,
        );
        coupons = rows.map((c) => ({
          name: c.name,
          type: c.type,
          value: Number(c.value),
          maxDiscount: c.maxDiscount == null ? null : Number(c.maxDiscount),
          minPurchase: c.minPurchase == null ? null : Number(c.minPurchase),
          validUntil: c.validUntil,
          onlyOfficialStore: c.onlyOfficialStore,
        }));
      }

      const cfg: PreviewConfig = {
        title: input.preview?.title ?? PREVIEW_DEFAULT.title,
        description: input.preview?.description ?? PREVIEW_DEFAULT.description,
        image: input.preview?.image ?? PREVIEW_DEFAULT.image,
        backgroundColor: input.preview?.backgroundColor ?? PREVIEW_DEFAULT.backgroundColor,
      };

      try {
        const { post } = buildPost({
          jobId: "preview", // fixed seed → stable, deterministic variable draw.
          product: SAMPLE_PRODUCT,
          link: "https://exemplo/produto",
          templateBody: input.templateBody,
          variables,
          coupons,
          preview: cfg,
          mode: input.preview?.mode ?? "card",
        });
        return { post };
      } catch (err) {
        if (err instanceof MalformedTemplateError || err instanceof InvalidProductError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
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

  // ── DISPATCHES (per (link × output group), for the per-dispatch UI) ─────────
  // One row per (CampaignLinkStatus × its STORED targetGroup) so the UI can act on
  // a single dispatch. We derive the fan-out from `cls.target_groups` (captured at
  // ingestion) — NOT from `campaign_group`, which `update()` mutably replaces and
  // would mis-attribute a link's historical targets.
  //
  // For each (link × stored group) we recompute the DETERMINISTIC
  //   jobId = campaignJobId(account, cls.canonicalProductId, group, cls.cooldownCycle)
  // (the same id the pipeline minted) and LEFT JOIN job + dispatch on it. `action`:
  //   'revert' — a delivered Job/Dispatch (a real sent message) exists;
  //   'force'  — resolved link but NO job for that group (cooldown-blocked) → the
  //              row carries rawLink + group so the UI can `forceDispatch`;
  //   'none'   — job pending / in-flight (nothing to undo yet).
  //
  // Keyset-paginated by cls.id ONLY (one cursor per LINK): we LIMIT links, then
  // expand each link's bounded `target_groups` in memory → a link never splits
  // across a page boundary (the prior LIMIT-on-(link×group) dropped rows).
  dispatches: publicProcedure
    .input(z.object({ campaignId: z.string().uuid() }).merge(cursorInput))
    .query(async ({ ctx, input }) => {
      const limit = input.limit ?? 50;

      // (1) Page the LINKS (keyset by cls.id). Each carries its stored fan-out
      //     target set + the product/cycle anchor for the deterministic job_id.
      const links = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaignLinkStatus.findMany({
            where: { accountId: ctx.accountId, campaignId: input.campaignId },
            orderBy: { id: "desc" },
            take: limit + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
            select: {
              id: true,
              rawLink: true,
              canonicalProductId: true,
              cooldownCycle: true,
              targetGroups: true,
            },
          }),
        ctx.db,
      );

      const hasMore = links.length > limit;
      const pageLinks = hasMore ? links.slice(0, limit) : links;

      // (2) Expand each link's STORED targetGroups → (link, group) pairs, and mint
      //     the deterministic campaignJobId per pair (only when product+cycle are
      //     known; a fully-blocked link still has them, see closeLinkStatusFanout).
      type Pair = {
        linkStatusId: string;
        rawLink: string;
        canonicalProductId: string | null;
        groupId: string;
        jobId: string | null;
      };
      const pairs: Pair[] = [];
      for (const l of pageLinks) {
        for (const groupId of l.targetGroups) {
          const jobId =
            l.canonicalProductId !== null && l.cooldownCycle !== null
              ? campaignJobId({
                  accountId: ctx.accountId,
                  canonicalProductId: l.canonicalProductId,
                  groupId,
                  cycle: l.cooldownCycle,
                })
              : null;
          pairs.push({
            linkStatusId: l.id,
            rawLink: l.rawLink,
            canonicalProductId: l.canonicalProductId,
            groupId,
            jobId,
          });
        }
      }

      // (3) Batch-resolve the jobs/dispatches (by jobId) and group subjects (by
      //     groupId). A missing job for a (resolved-link, group) = cooldown-blocked.
      const jobIds = [...new Set(pairs.map((p) => p.jobId).filter((x): x is string => x !== null))];
      const groupIds = [...new Set(pairs.map((p) => p.groupId))];

      const [jobs, dispatchesRows, groups] = await withAccount(
        ctx.accountId,
        (tx) =>
          Promise.all([
            jobIds.length
              ? tx.job.findMany({
                  where: { accountId: ctx.accountId, jobId: { in: jobIds } },
                  select: { jobId: true, state: true },
                })
              : Promise.resolve([] as { jobId: string; state: string }[]),
            jobIds.length
              ? dispatchesByJobIds(tx, ctx.accountId, jobIds)
              : Promise.resolve([] as DispatchByJob[]),
            groupIds.length
              ? tx.group.findMany({
                  where: { id: { in: groupIds } },
                  select: { id: true, subject: true },
                })
              : Promise.resolve([] as { id: string; subject: string }[]),
          ]),
        ctx.db,
      );

      const jobState = new Map(jobs.map((j) => [j.jobId, j.state]));
      const dispatchByJob = new Map(dispatchesRows.map((d) => [d.jobId, d]));
      const subjectByGroup = new Map(groups.map((g) => [g.id, g.subject]));

      const items = pairs.map((p) => {
        // The job exists only when a row was actually minted for this (link,group).
        const state = p.jobId !== null ? (jobState.get(p.jobId) ?? null) : null;
        const hasJob = p.jobId !== null && state !== null;
        const d = p.jobId !== null ? (dispatchByJob.get(p.jobId) ?? null) : null;
        return {
          linkStatusId: p.linkStatusId,
          rawLink: p.rawLink,
          groupId: p.groupId,
          groupSubject: subjectByGroup.get(p.groupId) ?? "",
          jobId: hasJob ? p.jobId : null,
          state,
          messageId: d?.messageId ?? null,
          chipId: d?.chipId ?? null,
          // 'revert' (delivered) | 'force' (cooldown-blocked) | 'none' (pending/in-flight).
          action: classifyDispatchAction({
            canonicalProductId: p.canonicalProductId,
            jobExists: hasJob,
            state,
            hasDispatch: d !== null,
          }),
        };
      });

      return {
        items,
        // Cursor anchors on the LAST link of the page (one cursor per link).
        nextCursor: hasMore ? pageLinks[pageLinks.length - 1]!.id : undefined,
      };
    }),

  // ── ACTIVITY (one row per captured message in the entry group) ──────────────
  // The "Atividade" tab: every message the entry group produced (campaign_link_status)
  // that reached a TERMINAL outcome, newest first — links that sent, links that failed
  // to resolve, duplicates (cooldown), and non-links. Messages still in the queue / being
  // processed (received, in_progress) are NOT shown. Per row: the resolved product
  // (thumb + name) or the failure name + the outcome status. One row per message.
  activity: publicProcedure
    .input(
      cursorInput.extend({
        campaignIds: z.array(z.string().uuid()).optional(),
        statuses: z
          .array(
            z.enum([
              "delivered",
              "partial",
              "duplicate",
              "no_product",
              "no_coverage",
              "no_link",
            ]),
          )
          .optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const limit = input.limit ?? 50;
      const statusFilter =
        input.statuses && input.statuses.length > 0 ? new Set<string>(input.statuses) : null;

      // Page the TERMINAL messages (one row per campaign_link_status), newest first.
      // `received`/`in_progress` (still in the queue / being processed) are excluded —
      // Atividade only shows settled outcomes.
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaignLinkStatus.findMany({
            where: {
              accountId: ctx.accountId,
              status: { in: ["completed", "partial", "not_blasted", "no_link"] },
              ...(input.campaignIds && input.campaignIds.length > 0
                ? { campaignId: { in: input.campaignIds } }
                : {}),
            },
            orderBy: { id: "desc" },
            take: limit + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
            select: {
              id: true,
              campaignId: true,
              canonicalProductId: true,
              status: true,
              reason: true,
              createdAt: true,
              campaign: { select: { name: true } },
              canonicalProduct: { select: { name: true, imageUrl: true } },
            },
          }),
        ctx.db,
      );

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;

      const items = page
        .map((m) => ({
          id: m.id,
          ts: m.createdAt.toISOString(),
          campaignId: m.campaignId,
          campaignName: m.campaign.name,
          productName: m.canonicalProduct?.name ?? null,
          thumbUrl: m.canonicalProduct?.imageUrl ?? null,
          status: activityStatus(m.status, m.reason, m.canonicalProductId),
        }))
        .filter((r) => (statusFilter ? statusFilter.has(r.status) : true));

      return {
        items,
        nextCursor: hasMore ? page[page.length - 1]!.id : undefined,
      };
    }),

  // ── QUEUE (the "Fila" tab) — pending links per campaign, in dispatch order ───
  // One column per campaign that has links still queued/being processed (the
  // NON-terminal campaign_link_status: received / in_progress), oldest-first (the
  // next to blast on top). A card = a product waiting to fan out to the campaign's
  // exit groups. The link whose round is the campaign's OPEN round (currentRoundKey,
  // only while active) shows `sending`; the rest `queued`. ETA reuses the per-round
  // staggered projection (estimateDelivery), shifted by 1 when a head round is
  // already dispatching. `total` = the queue depth (the tab's "Fila (N)").
  queue: publicProcedure.query(async ({ ctx }) => {
    const CAP = 500;
    const [rows, rankRows] = await withAccount(
      ctx.accountId,
      (tx) =>
        Promise.all([
          tx.campaignLinkStatus.findMany({
            where: {
              accountId: ctx.accountId,
              status: { in: ["received", "in_progress"] },
            },
            orderBy: { id: "asc" },
            take: CAP,
            select: {
              id: true,
              campaignId: true,
              canonicalProductId: true,
              cooldownCycle: true,
              canonicalProduct: { select: { name: true, imageUrl: true } },
              campaign: {
                select: {
                  id: true,
                  name: true,
                  status: true,
                  state: true,
                  currentRoundKey: true,
                  window: true,
                  daysOfWeek: true,
                  intervalMs: true,
                  nextAllowedAt: true,
                  account: { select: { timezone: true } },
                },
              },
            },
          }),
          // Each round's manual queue rank + the gate's tiebreak keys (one row per
          // round_key; all its jobs share the rank).
          tx.job.findMany({
            where: {
              accountId: ctx.accountId,
              source: "campaign",
              state: "pending",
              roundKey: { not: null },
            },
            select: { roundKey: true, queueRank: true, depositedAt: true, seq: true },
            distinct: ["roundKey"],
          }),
        ]),
      ctx.db,
    );
    const rankByRound = new Map(
      rankRows.map((r) => [
        r.roundKey!,
        { rank: r.queueRank, depositedAt: r.depositedAt, seq: r.seq },
      ]),
    );

    const roundKeyOfLink = (l: (typeof rows)[number]): string | null =>
      l.canonicalProductId !== null && l.cooldownCycle !== null
        ? roundKeyOf({
            batchId: l.campaignId,
            canonicalProductId: l.canonicalProductId,
            cycle: l.cooldownCycle,
          })
        : null;

    // Group by campaign.
    const byCampaign = new Map<string, typeof rows>();
    for (const r of rows) {
      const bucket = byCampaign.get(r.campaignId) ?? [];
      bucket.push(r);
      byCampaign.set(r.campaignId, bucket);
    }

    const now = new Date();
    const columns = [...byCampaign.values()].map((links) => {
      const c = links[0]!.campaign;
      const tz = c.account?.timezone ?? "America/Sao_Paulo";
      const active = c.status === "active" && c.state === "active";

      // Sort by the ACTUAL dispatch order — the SAME keys the gate uses:
      // (queue_rank, deposited_at, seq). Unranked (no product yet) links fall last.
      const sorted = links
        .map((l) => {
          const rk = roundKeyOfLink(l);
          const meta = rk ? rankByRound.get(rk) : undefined;
          return { l, rk, rank: meta?.rank ?? null, dep: meta?.depositedAt ?? null, seq: meta?.seq ?? null };
        })
        .sort((a, b) => {
          if (a.rank !== null && b.rank !== null) {
            if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
            // tie on rank → deposited_at, then seq (gate's tiebreak).
            if (a.dep && b.dep && a.dep.getTime() !== b.dep.getTime())
              return a.dep.getTime() - b.dep.getTime();
            if (a.seq !== null && b.seq !== null && a.seq !== b.seq)
              return a.seq < b.seq ? -1 : 1;
            return 0;
          }
          if (a.rank === null && b.rank === null) return a.l.id < b.l.id ? -1 : 1;
          return a.rank === null ? 1 : -1;
        });

      // Head is "sending" when the campaign is active AND the first queued round is
      // the one the gate has OPEN. Its round drains NOW, so the queued ETAs start at
      // the NEXT round → shift the projection by 1.
      const headSending =
        active && sorted[0] != null && sorted[0].rk !== null && sorted[0].rk === c.currentRoundKey;

      const times = estimateDelivery(
        sorted.length,
        now,
        c.nextAllowedAt ?? null,
        c.window as unknown as ScheduleWindow | null,
        c.daysOfWeek,
        c.intervalMs,
        tz,
      );

      const items = sorted.map(({ l, rank }, k) => {
        const sending = k === 0 && headSending;
        const t = sending ? null : times?.[k - (headSending ? 1 : 0)];
        return {
          id: l.id,
          productName: l.canonicalProduct?.name ?? null,
          thumbUrl: l.canonicalProduct?.imageUrl ?? null,
          status: sending ? "sending" : "queued",
          eta: t ? t.toISOString() : null,
          // draggable only when it has a real round (rank) and isn't the sending head.
          reorderable: rank !== null && !sending,
        };
      });

      return { campaignId: c.id, campaignName: c.name, items };
    });

    columns.sort((a, b) => a.campaignName.localeCompare(b.campaignName));

    return { columns, total: rows.length };
  }),

  // ── REORDER the queue (Fila tab) — move a queued link before another ─────────
  // Manual dispatch order: the pure `reorderRanks` permutes the EXISTING queue_rank
  // values among the campaign's reorderable ROUNDS (deduped — two links can map to
  // one round), so the set of ranks is invariant. The gate opens rounds by
  // queue_rank, so this changes dispatch order. The OPEN round (currentRoundKey) is
  // pinned by IDENTITY. `beforeId`/`movedId` are LINK ids, mapped to their round.
  reorderQueue: publicProcedure
    .input(
      z.object({
        campaignId: z.string().uuid(),
        movedId: z.string().uuid(),
        beforeId: z.string().uuid().nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      withAccount(
        ctx.accountId,
        async (tx) => {
          const campaign = await tx.campaign.findUnique({
            where: { id: input.campaignId },
            select: { id: true, currentRoundKey: true },
          });
          if (!campaign)
            throw new TRPCError({ code: "NOT_FOUND", message: "campanha não encontrada" });

          // Serialize against the gate's round-open (which row-locks the campaign)
          // so the queue_rank ORDER BY key isn't read mid-permutation.
          await tx.$executeRaw`SELECT id FROM campaign WHERE id = ${input.campaignId} FOR UPDATE`;

          const links = await tx.campaignLinkStatus.findMany({
            where: {
              accountId: ctx.accountId,
              campaignId: input.campaignId,
              status: { in: ["received", "in_progress"] },
              canonicalProductId: { not: null },
              cooldownCycle: { not: null },
            },
            select: { id: true, canonicalProductId: true, cooldownCycle: true },
          });

          // LINK id → round_key (two links may share a round).
          const roundByLink = new Map<string, string>();
          for (const l of links) {
            roundByLink.set(
              l.id,
              roundKeyOf({
                batchId: input.campaignId,
                canonicalProductId: l.canonicalProductId!,
                cycle: l.cooldownCycle!,
              }),
            );
          }
          const roundKeys = [...new Set(roundByLink.values())];
          if (roundKeys.length < 2) return { moved: 0 };

          const rankRows = await tx.job.findMany({
            where: {
              accountId: ctx.accountId,
              batchId: input.campaignId,
              state: "pending",
              roundKey: { in: roundKeys },
            },
            select: { roundKey: true, queueRank: true },
            distinct: ["roundKey"],
          });
          const rounds: QueueRound[] = rankRows
            .filter((r) => r.roundKey !== null && r.queueRank !== null)
            .map((r) => ({ roundKey: r.roundKey!, rank: r.queueRank! }));

          const movedRound = roundByLink.get(input.movedId);
          if (!movedRound)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "este item não pode ser reordenado",
            });
          const beforeRound = input.beforeId ? (roundByLink.get(input.beforeId) ?? null) : null;

          const updates = reorderRanks(rounds, campaign.currentRoundKey, movedRound, beforeRound);
          for (const u of updates) {
            await tx.job.updateMany({
              where: {
                accountId: ctx.accountId,
                batchId: input.campaignId,
                roundKey: u.roundKey,
                state: "pending",
              },
              data: { queueRank: u.rank },
            });
          }
          return { moved: updates.length };
        },
        ctx.db,
      ),
    ),

  // ── REVERT a SINGLE dispatch (Idempotency-Key; idempotent per job_id) ────────
  // Reverts ONE sent message by job_id (cancel-if-pending + revoke-if-sent via the
  // dispatching chip). Does NOT touch the rest of the campaign.
  revertDispatch: externalEffectProcedure
    .input(z.object({ jobId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const deps = revertDeps(ctx);
      return revertJobDomain(deps, ctx.accountId, input.jobId);
    }),

  // ── FORCE a SINGLE blocked row (Idempotency-Key; idempotent per row) ────────
  // Scenario B: force-send the one cooldown-blocked (link, group). Reuses
  // `forceLink` (writes a forced reservation with forced_seq != '' that escapes
  // the cooldown). The per-row idempotency key derives from the action key + the
  // (rawLink, groupId) pair so a double-click on the same row is a no-op.
  forceDispatch: externalEffectProcedure
    .input(
      z.object({
        campaignId: z.string().uuid(),
        rawLink: z.string().min(1),
        groupId: z.string().uuid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const r = await forceLink({
        accountId: ctx.accountId,
        campaignId: input.campaignId,
        rawLink: input.rawLink,
        groupIds: [input.groupId],
        // per-row idempotency: scope the action key to (rawLink × group) so each
        // blocked row forces independently and idempotently.
        idempotencyKey: `${ctx.idempotencyKey}:${input.rawLink}:${input.groupId}`,
        who: "operador",
      });
      if (r.outcome !== "resolved") {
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
});
