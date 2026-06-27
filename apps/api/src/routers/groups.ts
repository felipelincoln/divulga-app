// @divulga/api — GROUPS router.
//
// 03-api-contratos §4. The Group entity is the GLOBAL VIEW reconciled by the
// transport discovery; creation is ONLY via discovery (no manual POST). Here
// live: the group's manual lifecycle (PATCH + enable/disable) and the PER-CHIP
// CURATION (chip×group.canSend — GET/PUT).
//
// GENERAL RULES mirrored from the exemplars (campanhas.ts / chips.ts):
//  - account_id NEVER comes from the input — it comes from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS).
//  - paginated lists → { items, nextCursor } (keyset).
//  - a disabled group is INERT (no WhatsApp pull/push); NEVER hard-delete (06-ciclo-vida).
//
// The group has TWO orthogonal cycles (schema): `membership` (GroupMembership,
// driven by discovery) and `state` (LifecycleState, driven by the user). For
// groups `state` is only active/disabled; enable/disable operates on it.
// Curation is the ChipGroup.canSend relation.
//
// rediscover depends on groupFetchAllParticipating on the socket's next open
// (transport front): // WIRE-RUNTIME — here we only signal the request.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";
import {
  campaignJobId,
  makeGroupLifecycle,
  estimateDelivery,
  type ScheduleWindow,
} from "@divulga/domain";
import { isGroupActive } from "@divulga/contracts";
import {
  resyncAccountGroups,
  fetchGroupPhotoUrl,
  resyncGroupOnEnable,
} from "@divulga/workers";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const lifecycleState = z.enum(["active", "disabled"]);
const membership = z.enum([
  "discovered",
  "active",
  "left",
  "full",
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

// The group lifecycle (enable/disable + the pending-job sweep) lives in the domain
// service makeGroupLifecycle — the canonical use case, shared so no router/worker
// re-implements it. cancelPendingJobsForGroup moved to @divulga/domain
// (groups/jobs.ts → cancelGroupJobs).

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
              // by default shows only active groups; an explicit filter overrides.
              ...(input?.state ? { state: input.state } : { state: "active" }),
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
            select: { jid: true, accountId: true, state: true },
          }),
        ctx.db,
      );
      if (!g || g.accountId !== ctx.accountId || !isGroupActive(g.state))
        return { url: null as string | null };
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
      const [jobs, dispatchRows, campaigns, chipGroups] = await withAccount(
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
                dispatchedAt: true,
                chip: { select: { label: true } },
              },
            }),
            tx.campaign.findMany({
              where: { accountId: ctx.accountId, id: { in: campaignIds } },
              select: {
                id: true,
                name: true,
                window: true,
                daysOfWeek: true,
                intervalMs: true,
                nextAllowedAt: true,
                account: { select: { timezone: true } },
              },
            }),
            tx.chipGroup.findMany({
              where: {
                accountId: ctx.accountId,
                groupId: input.groupId,
                participates: true,
              },
              select: { chip: { select: { label: true } } },
            }),
          ]),
        ctx.db,
      );

      const stateByJob = new Map(jobs.map((j) => [j.jobId, j.state]));
      const dispatchByJob = new Map(dispatchRows.map((d) => [d.jobId, d]));
      const nameByCampaign = new Map(campaigns.map((c) => [c.id, c.name]));

      // ── PER-PENDING-LINK delivery estimate (per-round GCRA projection) ────────
      // A pending link = its (link→group) job exists, is 'pending', and has no
      // dispatch yet. Each campaign link fans out to ALL the campaign's target
      // groups in ONE GCRA round, so this group's pending links from a given
      // campaign occupy CONSECUTIVE rounds: the k-th oldest pending link → round k.
      const tz = campaigns[0]?.account?.timezone ?? "America/Sao_Paulo";
      const pendingByCampaign = new Map<string, typeof page>();
      for (const { l, jobId } of withJob) {
        if (
          jobId !== null &&
          stateByJob.get(jobId) === "pending" &&
          dispatchByJob.get(jobId) == null
        ) {
          const bucket = pendingByCampaign.get(l.campaignId) ?? [];
          bucket.push(l);
          pendingByCampaign.set(l.campaignId, bucket);
        }
      }

      const estimatedAtByLink = new Map<string, Date>();
      for (const c of campaigns) {
        const pending = pendingByCampaign.get(c.id);
        if (!pending || pending.length === 0) continue;
        const sorted = [...pending].sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        );
        const times = estimateDelivery(
          sorted.length,
          new Date(),
          c.nextAllowedAt ?? null,
          c.window as unknown as ScheduleWindow,
          c.daysOfWeek,
          c.intervalMs,
          tz,
        );
        if (!times) continue;
        sorted.forEach((l, k) => {
          const t = times[k];
          if (t) estimatedAtByLink.set(l.id, t);
        });
      }

      const items = withJob.map(({ l, jobId }) => {
        const d = jobId !== null ? (dispatchByJob.get(jobId) ?? null) : null;
        return {
          linkStatusId: l.id,
          rawLink: l.rawLink,
          campaignName: nameByCampaign.get(l.campaignId) ?? "Campanha",
          chipLabel: d?.chip.label ?? null,
          occurredAt: d?.dispatchedAt ?? l.createdAt,
          delivered: d !== null,
          state: jobId !== null ? (stateByJob.get(jobId) ?? null) : null,
          estimatedAt: estimatedAtByLink.get(l.id) ?? null,
        };
      });

      const chips = chipGroups.map((cg) => cg.chip.label);

      return {
        items,
        nextCursor: hasMore ? page[page.length - 1]!.id : undefined,
        chips,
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

  // ── ENABLE / DISABLE (lifecycle — disabled receives no sends) ───────────────
  // Both delegate to the canonical domain service (makeGroupLifecycle): cancel the
  // group's pending+unlocked jobs inside the same tx, flip `state`, and (enable
  // only) fire a best-effort per-group resync. No group logic re-derived here.
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const lifecycle = makeGroupLifecycle({ db: ctx.db, resyncGroupOnEnable });
      return lifecycle.enable(ctx.accountId, input.id);
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const lifecycle = makeGroupLifecycle({ db: ctx.db, resyncGroupOnEnable });
      return lifecycle.disable(ctx.accountId, input.id);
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
