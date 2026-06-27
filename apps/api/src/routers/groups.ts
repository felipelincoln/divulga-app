// @divulga/api — GROUPS router.
//
// 03-api-contratos §4. The Group entity is the GLOBAL VIEW reconciled by the
// transport discovery; creation is ONLY via discovery (no manual POST). Here
// live: the group's manual lifecycle (PATCH/mark-curated/archive +
// enable/disable) and the PER-CHIP CURATION (chip×group.canSend — GET/PUT).
//
// GENERAL RULES mirrored from the exemplars (campanhas.ts / chips.ts):
//  - account_id NEVER comes from the input — it comes from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS).
//  - paginated lists → { items, nextCursor } (keyset).
//  - DELETE/archive = soft (state=archived); NEVER hard-delete (06-ciclo-vida).
//
// The group has TWO orthogonal cycles (schema): `membership` (GroupMembership,
// driven by discovery) and `state` (LifecycleState, driven by the user). The
// filter/mark-curated operates on `membership`; archive/enable/disable on
// `state`. Curation is the ChipGroup.canSend relation.
//
// rediscover depends on groupFetchAllParticipating on the socket's next open
// (transport front): // WIRE-RUNTIME — here we only signal the request.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";
import { campaignJobId } from "@divulga/domain";
import { resyncAccountGroups, fetchGroupPhotoUrl } from "@divulga/workers";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const lifecycleState = z.enum(["active", "disabled", "archived"]);
const membership = z.enum([
  "discovered",
  "active",
  "left",
  "full",
  "curated",
  "ineligible",
]);

const editGroupInput = z.object({
  id: z.string().uuid(),
  enabled: z.boolean().optional(),
  preferredChipId: z.string().uuid().nullable().optional(),
});

const curateChipInput = z.object({
  id: z.string().uuid(), // chipId
  groups: z.array(
    z.object({
      groupId: z.string().uuid(),
      canSend: z.boolean(),
    }),
  ),
});

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const groupsRouter = router({
  // ── GLOBAL LIST (reconciled, paginated) ─────────────────────────────────────
  list: publicProcedure
    .input(
      cursorInput
        .extend({
          state: lifecycleState.optional(),
          membership: membership.optional(),
          search: z.string().optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.findMany({
            where: {
              accountId: ctx.accountId,
              // by default hides archived; an explicit filter overrides.
              ...(input?.state
                ? { state: input.state }
                : { state: { not: "archived" } }),
              ...(input?.membership ? { membership: input.membership } : {}),
              // server-side name search (keeps keyset pagination intact).
              ...(input?.search && input.search.trim()
                ? {
                    subject: {
                      contains: input.search.trim(),
                      mode: "insensitive" as const,
                    },
                  }
                : {}),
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

  // ── DETAIL (+ which chip serves it + summary metrics) ───────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const g = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.findUnique({
            where: { id: input.id },
            include: {
              preferredChip: true,
              assignment: true, // preferred/fallback chip (read-only, from orchestration)
              chipGroups: true, // per-chip curation (canSend/isAdmin/participates)
            },
          }),
        ctx.db,
      );
      if (!g) throw new TRPCError({ code: "NOT_FOUND", message: "grupo não encontrado" });
      return g;
    }),

  // ── LAZY GROUP PHOTO — on-demand preview URL via a live chip (NOT persisted) ──
  // The web react-query-caches the result; here we only resolve it through a
  // connected chip's socket. null when no live chip (split deploy / all down) or
  // no picture / privacy.
  photo: publicProcedure
    .input(z.object({ groupId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const g = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.findUnique({
            where: { id: input.groupId },
            select: { jid: true, accountId: true },
          }),
        ctx.db,
      );
      if (!g || g.accountId !== ctx.accountId) return { url: null as string | null };
      const url = await fetchGroupPhotoUrl(ctx.accountId, input.groupId, g.jid);
      return { url };
    }),

  // ── SENDS to this group (the bot's dispatches) — chat-thread source ──────────
  // Pivots campaigns.dispatches by GROUP: pages the links whose stored fan-out
  // targeted this group, mints the deterministic job_id per (link → group), and
  // resolves the dispatch (when + which chip) + job state + campaign name. Newest
  // first (the UI reverses it for the chat thread).
  dispatches: publicProcedure
    .input(z.object({ groupId: z.string().uuid() }).merge(cursorInput))
    .query(async ({ ctx, input }) => {
      const limit = input.limit ?? 50;

      const links = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaignLinkStatus.findMany({
            where: {
              accountId: ctx.accountId,
              targetGroups: { has: input.groupId },
            },
            orderBy: { id: "desc" },
            take: limit + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
            select: {
              id: true,
              rawLink: true,
              canonicalProductId: true,
              cooldownCycle: true,
              campaignId: true,
              createdAt: true,
            },
          }),
        ctx.db,
      );

      const hasMore = links.length > limit;
      const page = hasMore ? links.slice(0, limit) : links;

      // Mint the deterministic job_id for each (link → this group).
      const withJob = page.map((l) => ({
        l,
        jobId:
          l.canonicalProductId !== null && l.cooldownCycle !== null
            ? campaignJobId({
                accountId: ctx.accountId,
                canonicalProductId: l.canonicalProductId,
                groupId: input.groupId,
                cycle: l.cooldownCycle,
              })
            : null,
      }));

      const jobIds = [
        ...new Set(
          withJob
            .map((w) => w.jobId)
            .filter((x): x is NonNullable<typeof x> => x !== null),
        ),
      ];
      const campaignIds = [...new Set(page.map((l) => l.campaignId))];

      // Empty `in: []` matches nothing → no ternary needed (keeps the inferred
      // Prisma select payload types intact, incl. the `chip` relation).
      const [jobs, dispatchRows, campaigns] = await withAccount(
        ctx.accountId,
        (tx) =>
          Promise.all([
            tx.job.findMany({
              where: { accountId: ctx.accountId, jobId: { in: jobIds } },
              select: { jobId: true, state: true },
            }),
            tx.dispatch.findMany({
              where: { accountId: ctx.accountId, jobId: { in: jobIds } },
              select: {
                jobId: true,
                despachadoEm: true,
                chip: { select: { label: true } },
              },
            }),
            tx.campaign.findMany({
              where: { accountId: ctx.accountId, id: { in: campaignIds } },
              select: { id: true, name: true },
            }),
          ]),
        ctx.db,
      );

      const stateByJob = new Map(jobs.map((j) => [j.jobId, j.state]));
      const dispatchByJob = new Map(dispatchRows.map((d) => [d.jobId, d]));
      const nameByCampaign = new Map(campaigns.map((c) => [c.id, c.name]));

      const items = withJob.map(({ l, jobId }) => {
        const d = jobId !== null ? (dispatchByJob.get(jobId) ?? null) : null;
        return {
          linkStatusId: l.id,
          rawLink: l.rawLink,
          campaignName: nameByCampaign.get(l.campaignId) ?? "Campanha",
          chipLabel: d?.chip.label ?? null,
          occurredAt: d?.despachadoEm ?? l.createdAt,
          delivered: d !== null,
          state: jobId !== null ? (stateByJob.get(jobId) ?? null) : null,
        };
      });

      return {
        items,
        nextCursor: hasMore ? page[page.length - 1]!.id : undefined,
      };
    }),

  // ── EDIT (partial PATCH — only real schema columns) ─────────────────────────
  // Assignment (current_chip/covered) is read-only (comes from orchestration);
  // here the user only adjusts what belongs to them: enabled + chip preference.
  update: publicProcedure
    .input(editGroupInput)
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: {
              ...(input.enabled !== undefined && { enabled: input.enabled }),
              ...(input.preferredChipId !== undefined && {
                preferredChipId: input.preferredChipId,
              }),
            },
          }),
        ctx.db,
      );
    }),

  // ── MARK CURATED (manual membership cycle) ──────────────────────────────────
  markCurated: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: { membership: "curated" },
          }),
        ctx.db,
      );
    }),

  // ── ARCHIVE = soft delete (user lifecycle) ──────────────────────────────────
  archive: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: { state: "archived", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE (lifecycle — disabled receives no sends) ───────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: { state: "active", disabledAt: null },
          }),
        ctx.db,
      );
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: { state: "disabled", disabledAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── RESYNC — "Refresh" button (re-fetch groups+members + reaper) ────────────
  // FULL snapshot per live chip + reconcile: picks up NEW groups, updates the
  // member count and REAPS groups the chip has left. In all-in-one it reaches the
  // live sockets; in a split deploy it's a no-op (chips:0). §refresh-membros.
  resync: publicProcedure.mutation(async ({ ctx }) => {
    return resyncAccountGroups(ctx.accountId);
  }),

  // ── PER-CHIP CURATION — GET (groups from the chip's snapshot) ───────────────
  // 03-api §4: GET /chips/:id/grupos → [{ grupoId, jid, subject, podeEnviar }].
  // Curation lives in the chip×group relation (ChipGroup.canSend).
  chipGroups: publicProcedure
    .input(z.object({ id: z.string().uuid() })) // chipId
    .query(async ({ ctx, input }) => {
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.chipGroup.findMany({
            where: { accountId: ctx.accountId, chipId: input.id },
            include: { group: { select: { jid: true, subject: true } } },
            orderBy: { createdAt: "desc" },
          }),
        ctx.db,
      );
      return {
        items: rows.map((r) => ({
          groupId: r.groupId,
          jid: r.group.jid,
          subject: r.group.subject,
          canSend: r.canSend,
          isAdmin: r.isAdmin,
          participates: r.participates,
        })),
      };
    }),

  // ── PER-CHIP CURATION — PUT (replaces the canSend set) ──────────────────────
  // 03-api §4: PUT /chips/:id/grupos. Curation = eligibility (NOT assignment,
  // which is runtime read-only). Applies canSend item-by-item over the chip's
  // existing relations (relations are born from discovery — we don't create them here).
  curateChip: publicProcedure
    .input(curateChipInput)
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        async (tx) => {
          for (const item of input.groups) {
            await tx.chipGroup.updateMany({
              where: {
                accountId: ctx.accountId,
                chipId: input.id,
                groupId: item.groupId,
              },
              data: { canSend: item.canSend },
            });
          }
          const updated = await tx.chipGroup.findMany({
            where: { accountId: ctx.accountId, chipId: input.id },
            select: { groupId: true, canSend: true },
          });
          return { items: updated };
        },
        ctx.db,
      );
    }),

  // ── REDISCOVER (re-reads groupFetchAllParticipating on the next open) ───────
  // WIRE-RUNTIME: the real discovery runs on the TRANSPORT front (the live
  // socket's onGroups hook). Here we only register the request; the
  // reconciliation arrives via discovery. Keeps the POST /chips/:id/grupos/rediscover contract.
  rediscover: publicProcedure
    .input(z.object({ id: z.string().uuid() })) // chipId
    .mutation(async ({ ctx, input }) => {
      // ensure the chip exists in this account before signaling.
      const chip = await withAccount(
        ctx.accountId,
        (tx) => tx.chip.findUnique({ where: { id: input.id }, select: { id: true } }),
        ctx.db,
      );
      if (!chip) throw new TRPCError({ code: "NOT_FOUND", message: "chip não encontrado" });
      // WIRE-RUNTIME: enqueue groupFetchAllParticipating on the chip transport's
      // next open and reconcile Group/ChipGroup from the snapshot.
      return { requested: true, chipId: input.id };
    }),
});
