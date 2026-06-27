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

import { windowSchema, isGroupActive } from "@divulga/contracts";
import { withAccount, Prisma } from "@divulga/db";
import {
  revertJob as revertJobDomain,
  classifyDispatchAction,
  campaignJobId,
  buildPost,
  estimateDelivery,
  PREVIEW_DEFAULT,
  InvalidProductError,
  MalformedTemplateError,
  type ScheduleWindow,
  type Coupon as CouponAssembly,
  type PreviewConfig,
  type CanonicalProduct,
  type VariableLib,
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

// The campaign window: the contract's HH:MM (24h) regex on start/end PLUS an order
// refine (start < end). A malformed/inverted window must fail HERE at create/edit —
// never as a `(window->>'start')::time` cast exception inside reserveNext's TX or a
// zombie campaign the gate can never open. (Lexicographic "HH:MM" < works because
// both are zero-padded 24h.)
const campaignWindow = windowSchema.refine(
  (w) => w.start < w.end,
  "janela: start deve ser < end",
);

const createCampaignInput = z.object({
  name: z.string().min(1),
  templateBody: z.string().min(1),
  templateValidated: z.boolean().optional(),
  couponId: z.string().uuid().optional(),
  targetGroupIds: z.array(z.string().uuid()).optional(),
  window: campaignWindow,
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  intervalMs: z.number().int().positive(),
  entryGroupJid: z.string().optional(),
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

/**
 * convert-affiliate GUARD: a campaign that converts the affiliate link REQUIRES
 * the account's Shopee key to be health-checked (`state === 'active'`) — merely
 * registered is not enough. Reuses the same contract `config.shopee.get` reads.
 */
async function assertShopeeActive(
  accountId: string,
  db: Parameters<typeof withAccount>[2],
): Promise<void> {
  const key = await withAccount(
    accountId,
    (tx) =>
      tx.accountShopeeKey.findFirst({
        where: { accountId },
        orderBy: { createdAt: "desc" },
        select: { state: true },
      }),
    db,
  );
  if (!key || key.state !== "active") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Cadastre e valide suas credenciais Shopee para converter afiliado",
    });
  }
}

// A disabled entry group is INERT (no ingestion) — reject setting it as entry.
async function assertEntryGroupActive(
  accountId: string,
  db: Parameters<typeof withAccount>[2],
  entryGroupJid: string,
): Promise<void> {
  const grp = await withAccount(
    accountId,
    (tx) =>
      tx.group.findUnique({
        where: { accountId_jid: { accountId, jid: entryGroupJid } },
        select: { state: true },
      }),
    db,
  );
  if (grp && !isGroupActive(grp.state)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "grupo de entrada desabilitado" });
  }
}

// FIXED sample product for the live preview (no real product at edit time). A
// believable card "how it'll look on WhatsApp" without any user data.
const SAMPLE_PRODUCT: CanonicalProduct = {
  shopId: 123456,
  itemId: 987654,
  name: "Camiseta Premium Algodão",
  price: 79.9, // reais (assembly works in reais)
  safeImage: "https://exemplo/imagem-produto.jpg",
  degraded: false,
};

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
            include: { groups: true, coupon: true },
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
      // convert-affiliate guard: gate on health-checked keys (state === 'active').
      if (input.convertAffiliate === true) {
        await assertShopeeActive(ctx.accountId, ctx.db);
      }
      // entry group must be ACTIVE — a disabled group is INERT (no ingestion).
      if (input.entryGroupJid) {
        await assertEntryGroupActive(ctx.accountId, ctx.db, input.entryGroupJid);
      }
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.create({
            data: {
              accountId: ctx.accountId,
              name: input.name,
              templateBody: input.templateBody,
              templateValidated: input.templateValidated ?? false,
              couponId: input.couponId,
              window: input.window as never,
              daysOfWeek: input.daysOfWeek ?? [],
              intervalMs: input.intervalMs,
              entryGroupJid: input.entryGroupJid,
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

  // ── EDIT (re-queues the pending queue on cadence change) ────────────────────
  update: publicProcedure
    .input(editCampaignInput)
    .mutation(async ({ ctx, input }) => {
      const { id, targetGroupIds, preview, ...rest } = input;

      // convert-affiliate guard: same gate as create when turning conversion ON.
      if (rest.convertAffiliate === true) {
        await assertShopeeActive(ctx.accountId, ctx.db);
      }
      // entry group must be ACTIVE — a disabled group is INERT (no ingestion).
      if (rest.entryGroupJid) {
        await assertEntryGroupActive(ctx.accountId, ctx.db, rest.entryGroupJid);
      }

      return withAccount(
        ctx.accountId,
        async (tx) => {
          // Load the current cadence to decide whether to re-queue.
          const current = await tx.campaign.findUnique({
            where: { id },
            select: {
              window: true,
              intervalMs: true,
              daysOfWeek: true,
              accountId: true,
            },
          });
          if (!current) {
            throw new TRPCError({ code: "NOT_FOUND", message: "campanha não encontrada" });
          }

          // re-sync target groups if present in the input (replaces the set).
          if (targetGroupIds) {
            await tx.campaignGroup.deleteMany({ where: { campaignId: id } });
            if (targetGroupIds.length > 0) {
              await tx.campaignGroup.createMany({
                data: targetGroupIds.map((groupId) => ({ campaignId: id, groupId })),
              });
            }
          }

          const updated = await tx.campaign.update({
            where: { id },
            data: {
              ...(rest.name !== undefined && { name: rest.name }),
              ...(rest.templateBody !== undefined && { templateBody: rest.templateBody }),
              ...(rest.templateValidated !== undefined && {
                templateValidated: rest.templateValidated,
              }),
              ...(rest.couponId !== undefined && { couponId: rest.couponId }),
              ...(rest.window !== undefined && { window: rest.window as never }),
              ...(rest.daysOfWeek !== undefined && { daysOfWeek: rest.daysOfWeek }),
              ...(rest.intervalMs !== undefined && { intervalMs: rest.intervalMs }),
              ...(rest.entryGroupJid !== undefined && { entryGroupJid: rest.entryGroupJid }),
              ...(rest.convertAffiliate !== undefined && {
                convertAffiliate: rest.convertAffiliate,
              }),
              ...previewFields(preview),
            },
          });

          // CADENCE change → re-schedule the pending queue (product owner's call:
          // "cancel the current queue and re-enqueue with the new config; in-flight
          // items already out of the queue are unaffected"). We re-stamp the
          // pending rounds with the NEW schedule and reset the campaign cursor.
          const cadenceChanged =
            (rest.window !== undefined &&
              JSON.stringify(rest.window) !== JSON.stringify(current.window)) ||
            (rest.intervalMs !== undefined && rest.intervalMs !== current.intervalMs) ||
            (rest.daysOfWeek !== undefined &&
              JSON.stringify([...rest.daysOfWeek].sort()) !==
                JSON.stringify([...current.daysOfWeek].sort()));

          if (cadenceChanged) {
            await requeuePending(tx, ctx.accountId, id, {
              window: updated.window as unknown as ScheduleWindow,
              daysOfWeek: updated.daysOfWeek,
              intervalMs: updated.intervalMs,
            });
          }

          return updated;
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

  // ── NEXT DISPATCHES (estimate) ──────────────────────────────────────────────
  // Pure projection of the next `count` rounds from the GCRA gate state
  // (next_allowed_at) + the campaign window/days/interval in the account tz. An
  // APPROXIMATION ("previsto/aproximado") — the real timing also depends on the
  // live queue + INV.A state. Returns [] when unreachable (invalid window etc.).
  nextDispatches: publicProcedure
    .input(z.object({ id: z.string().uuid(), count: z.number().int().min(1).max(50) }))
    .query(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        async (tx) => {
          const c = await tx.campaign.findUnique({
            where: { id: input.id },
            select: {
              window: true,
              daysOfWeek: true,
              intervalMs: true,
              nextAllowedAt: true,
              account: { select: { timezone: true } },
            },
          });
          if (!c) return [];
          const tz = c.account?.timezone ?? "America/Sao_Paulo";
          const dispatches = estimateDelivery(
            input.count,
            new Date(),
            c.nextAllowedAt ?? null,
            c.window as unknown as ScheduleWindow,
            c.daysOfWeek,
            c.intervalMs,
            tz,
          );
          return dispatches ?? [];
        },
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

  // ── LIVE PREVIEW (pure / read-only — for the create form) ───────────────────
  // Renders a sample post on the fly against a FIXED sample product (there is no
  // real product at edit time). Resolves the coupon (if couponId) like the real
  // path and calls the pure `buildPost`. NO writes.
  preview: publicProcedure
    .input(
      z.object({
        templateBody: z.string(),
        couponId: z.string().uuid().optional(),
        preview: previewInput,
      }),
    )
    .query(async ({ ctx, input }) => {
      // user's $variables resolved for real (preview matches the editor's autocomplete).
      const variablesRaw = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.variable.findMany({
            where: { accountId: ctx.accountId, state: "active" },
            include: { values: true },
          }),
        ctx.db,
      );
      const variables: VariableLib[] = variablesRaw.map((v) => ({
        slug: v.slug.replace(/^\$/, ""),
        values: v.values.map((x) => x.value),
      }));

      // resolve the coupon (if any) the SAME way the snapshot loader does.
      let coupon: CouponAssembly | null = null;
      if (input.couponId) {
        const c = await withAccount(
          ctx.accountId,
          (tx) => tx.coupon.findUnique({ where: { id: input.couponId! } }),
          ctx.db,
        );
        if (c) {
          coupon = {
            type: c.type,
            value: Number(c.value),
            discountCap: c.discountCap ? Number(c.discountCap) : null,
            code: c.code,
            shopIdRestriction: c.shopIdRestriction,
            minPurchase: c.minPurchase ? Number(c.minPurchase) : null,
            validFrom: c.validFrom,
            validUntil: c.validUntil,
            active: c.status === "active",
          };
        }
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
          coupon,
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
              ? tx.dispatch.findMany({
                  where: { accountId: ctx.accountId, jobId: { in: jobIds } },
                  select: { jobId: true, messageId: true, chipId: true },
                })
              : Promise.resolve([] as { jobId: string; messageId: string; chipId: string }[]),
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

// ─────────────────────────────────────────────────────────────────────────────
// RE-QUEUE on cadence change — helper.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Re-anchors the campaign's GCRA gate after a cadence (window/interval/days)
 * change. Under the per-round gate there is no per-job schedule to re-stamp: the
 * pending jobs stay queued and the gate evaluates the NEW window/interval at claim
 * time. We simply clear the gate state so the next claim re-anchors to the next
 * valid window open under the new policy.
 *
 *  - `next_allowed_at = NULL` → the next round opens as soon as the (new) window is
 *    open (the GREATEST(now, COALESCE(tat, now)) in PASSO 1 anchors at now).
 *  - `current_round_key = NULL` → PASSO 1 opens a fresh round under the new cadence.
 *
 * Forced jobs are NOT affected (they are their own atomic units, born pending +
 * claimable with no round_key — the gate doesn't gate them by round). Editing the
 * window to one already CLOSED today → jobs wait until the next valid open (correct,
 * a deliberate behavior change).
 */
async function requeuePending(
  tx: Prisma.TransactionClient,
  _accountId: string,
  campaignId: string,
  _cadence: { window: ScheduleWindow; daysOfWeek: number[]; intervalMs: number },
): Promise<void> {
  await tx.campaign.update({
    where: { id: campaignId },
    data: { nextAllowedAt: null, currentRoundKey: null },
  });
}
