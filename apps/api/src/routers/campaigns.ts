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

import { withAccount, Prisma } from "@divulga/db";
import {
  revertJob as revertJobDomain,
  classifyDispatchAction,
  buildPost,
  restampRounds,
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

const createCampaignInput = z.object({
  name: z.string().min(1),
  templateBody: z.string().min(1),
  templateValidated: z.boolean().optional(),
  couponId: z.string().uuid().optional(),
  targetGroupIds: z.array(z.string().uuid()).optional(),
  window: z.object({ start: z.string(), end: z.string() }),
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
  // One row per (CampaignLinkStatus × CampaignGroup) so the UI can act on a single
  // dispatch. The deterministic campaignJobId is NOT recomputed in SQL: we join
  // through `reservation_cooldown` (rc), the SOURCE OF TRUTH that holds the job_id
  // of the (product × group × cycle) the link actually reserved (forced_seq='' =
  // the normal/original reservation). A missing rc row for a resolved link means
  // the reservation INSERT returned 0 → cooldown-blocked (scenario B). Then
  // LEFT JOIN job + dispatch on rc.job_id. `action`:
  //   'revert' — a delivered Job/Dispatch (a real sent message) exists;
  //   'force'  — resolved link but NO reservation/job for that group (blocked);
  //   'none'   — job pending / in-flight (nothing to undo yet).
  // Keyset-paginated by campaign_link_status.id (the link is the cursor anchor).
  dispatches: publicProcedure
    .input(z.object({ campaignId: z.string().uuid() }).merge(cursorInput))
    .query(async ({ ctx, input }) => {
      const limit = input.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.$queryRaw<
            Array<{
              linkStatusId: string;
              rawLink: string;
              canonicalProductId: string | null;
              groupId: string;
              groupSubject: string;
              jobId: string | null;
              state: string | null;
              messageId: string | null;
              chipId: string | null;
              hasDispatch: boolean;
            }>
          >`
            SELECT cls.id                 AS "linkStatusId",
                   cls.raw_link           AS "rawLink",
                   cls.canonical_product_id AS "canonicalProductId",
                   cg.group_id            AS "groupId",
                   g.subject              AS "groupSubject",
                   j.job_id               AS "jobId",
                   j.state::text          AS "state",
                   d.message_id           AS "messageId",
                   d.chip_id              AS "chipId",
                   (d.job_id IS NOT NULL) AS "hasDispatch"
            FROM campaign_link_status cls
            JOIN campaign_group cg ON cg.campaign_id = cls.campaign_id
            JOIN "group" g ON g.id = cg.group_id
            LEFT JOIN reservation_cooldown rc
              ON  rc.account_id            = cls.account_id
              AND rc.canonical_product_id  = cls.canonical_product_id
              AND rc.group_id              = cg.group_id
              AND rc.cooldown_cycle        = cls.cooldown_cycle
              AND rc.forced_seq            = ''
            LEFT JOIN job j ON j.job_id = rc.job_id
            LEFT JOIN dispatch d ON d.job_id = j.job_id
            WHERE cls.account_id = ${ctx.accountId}
              AND cls.campaign_id = ${input.campaignId}
              ${input.cursor ? Prisma.sql`AND cls.id < ${input.cursor}` : Prisma.empty}
            ORDER BY cls.id DESC, cg.group_id ASC
            LIMIT ${limit + 1}
          `,
        ctx.db,
      );

      const hasMore = rows.length > limit;
      const sliced = hasMore ? rows.slice(0, limit) : rows;
      const items = sliced.map((r) => ({
        linkStatusId: r.linkStatusId,
        rawLink: r.rawLink,
        groupId: r.groupId,
        groupSubject: r.groupSubject,
        jobId: r.jobId,
        state: r.state,
        messageId: r.messageId,
        chipId: r.chipId,
        // 'revert' (delivered) | 'force' (cooldown-blocked) | 'none' (pending/in-flight).
        action: classifyDispatchAction({
          canonicalProductId: r.canonicalProductId,
          jobId: r.jobId,
          state: r.state,
          hasDispatch: r.hasDispatch,
        }),
      }));

      return {
        items,
        nextCursor: hasMore ? sliced[sliced.length - 1]!.linkStatusId : undefined,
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
 * Re-schedules the campaign's PENDING queue after a cadence (window/interval/
 * days) change. Product owner's decision: "cancel the current queue and re-
 * enqueue with the new config; in-flight items already out of the queue are
 * unaffected."
 *
 * Pending = state='pending' AND sub_state IN ('awaiting_window','eligible')
 * (NOT 'on_lease'). Rounds were created together and share `available_at`, so we
 * group by `available_at` (in arrival order: available_at ASC, then deposited_at)
 * and re-stamp each round with the new schedule via firstWindowOpen/advanceRound,
 * advancing a local cursor. Each round's jobs get the SAME new `available_at`
 * (and sub_state='awaiting_window' if it's in the future, else 'eligible').
 *
 * The campaign cursor (`next_round_at`) is reset to the cursor AFTER the last
 * re-stamped round so future inbound links continue from there (or null if there
 * were no pending rounds).
 */
async function requeuePending(
  tx: Prisma.TransactionClient,
  accountId: string,
  campaignId: string,
  cadence: { window: ScheduleWindow; daysOfWeek: number[]; intervalMs: number },
): Promise<void> {
  const now = new Date();

  // account timezone (window/days are evaluated in it).
  const account = await tx.account.findUnique({
    where: { id: accountId },
    select: { timezone: true },
  });
  const tz = account?.timezone ?? "America/Sao_Paulo";

  // Pull the pending jobs ordered by round (available_at) then arrival.
  const pending = await tx.job.findMany({
    where: {
      accountId,
      batchId: campaignId,
      state: "pending",
      subState: { in: ["awaiting_window", "eligible"] },
    },
    select: { jobId: true, availableAt: true, depositedAt: true },
    orderBy: [{ availableAt: "asc" }, { depositedAt: "asc" }],
  });

  // Reset the campaign cursor first (no rounds scheduled yet).
  await tx.campaign.update({
    where: { id: campaignId },
    data: { nextRoundAt: null },
  });

  if (pending.length === 0) return;

  // Group the jobs into ROUNDS by their (old) available_at — a round = all the
  // group-jobs that share one scheduled instant. Preserve arrival order (the
  // query already sorted by available_at then deposited_at).
  const rounds: string[][] = []; // jobIds per round, in arrival order
  const keyOf = (d: Date | null) => (d ? d.toISOString() : "null");
  const indexByKey = new Map<string, number>();
  for (const j of pending) {
    const k = keyOf(j.availableAt);
    let idx = indexByKey.get(k);
    if (idx === undefined) {
      idx = rounds.length;
      indexByKey.set(k, idx);
      rounds.push([]);
    }
    rounds[idx]!.push(j.jobId);
  }

  // Re-stamp each round with the NEW schedule (pure cursor walk) and write back.
  const { availableAt, nextCursor } = restampRounds(
    rounds.length,
    now,
    cadence.intervalMs,
    cadence.window,
    cadence.daysOfWeek,
    tz,
  );
  for (let r = 0; r < rounds.length; r++) {
    const at = availableAt[r]!;
    const subState = at > now ? "awaiting_window" : "eligible";
    await tx.job.updateMany({
      where: { jobId: { in: rounds[r]! } },
      data: { availableAt: at, subState },
    });
  }

  // The campaign cursor continues from after the last re-stamped round.
  await tx.campaign.update({
    where: { id: campaignId },
    data: { nextRoundAt: nextCursor },
  });
}
