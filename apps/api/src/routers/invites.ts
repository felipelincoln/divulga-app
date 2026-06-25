// @divulga/api — INVITES router / capture router.
//
// 03-api-contratos §9. CRUD of the invite links (ConviteLink) + lifecycle
// (enable/disable) + copy-url. Each link has its OWN subset of groups
// (ConviteLinkGrupo) and a routing criterion (least_full).
//
// GENERAL RULES mirrored from the contracts (see campanhas.ts, the EXEMPLAR):
//  - conta_id NEVER comes from the input — it comes from ctx.contaId (single-workspace).
//  - every domain query runs under withConta (per-account RLS).
//  - paginated lists → { items, nextCursor } (keyset).
//  - DELETE = archive (soft); NEVER hard-delete (06-ciclo-vida).
//
// The routing (302 + optimistic reservation + invite_cache) lives in @divulga/domain
// (router) and is served by the public edge (apps/redirector). This router only
// does the CRUD of the ConviteLink entity; only the click AGGREGATES appear in
// metricas.captacao.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

// The ConviteLink `id` IS the slug (account subdomain/path). No default in the
// schema → the client chooses (a readable slug); we validate the format here.
const slugInput = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, {
    message: "slug: minúsculas, dígitos e hífens (sem hífen inicial).",
  });

const inviteCriterion = z.enum(["least_full"]);

const createInviteInput = z.object({
  slug: slugInput,
  name: z.string().min(1),
  sourceLabel: z.string().min(1).optional(),
  criterion: inviteCriterion.optional(),
  groupIds: z.array(z.string().uuid()).optional(),
});

const editInviteInput = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  sourceLabel: z.string().min(1).nullable().optional(),
  criterion: inviteCriterion.optional(),
  // re-syncs the link's group set when present (replaces the set).
  groupIds: z.array(z.string().uuid()).optional(),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Builds the link's public redirect URL (consumed by the front's "copy-url"
 * button). The 302 edge lives in apps/redirector; here we only compose the address
 * from the env-configured domain (REDIRECTOR_BASE_URL). WIRE-RUNTIME: swap for the
 * account's domain once the config exposes `redirector_dominio`.
 */
function publicUrl(slug: string): string {
  const base = (process.env.REDIRECTOR_BASE_URL ?? "https://r.divulga.app").replace(/\/+$/, "");
  return `${base}/c/${slug}`;
}

/** Maps the row → contract DTO (LinkConvite entity). */
function withUrl<T extends { id: string }>(row: T) {
  return { ...row, publicUrl: publicUrl(row.id) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const invitesRouter = router({
  // ── LIST ───────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.findMany({
            where: { accountId: ctx.accountId, state: { not: "archived" } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
            include: { _count: { select: { groups: true, clicks: true } } },
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      return {
        items: slice.map((r) => ({
          ...withUrl(r),
          groupsCount: r._count.groups,
          clicksTotal: r._count.clicks,
        })),
        nextCursor: hasMore ? slice[slice.length - 1]!.id : undefined,
      };
    }),

  // ── DETAIL (+ the link's groups) ────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const c = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.findUnique({
            where: { id: input.id },
            include: {
              groups: { include: { group: true } },
              _count: { select: { clicks: true } },
            },
          }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "link de convite não encontrado" });
      return {
        ...withUrl(c),
        groupIds: c.groups.map((g) => g.groupId),
        clicksTotal: c._count.clicks,
      };
    }),

  // ── CREATE (slug chosen by the client) ──────────────────────────────────────
  create: publicProcedure.input(createInviteInput).mutation(async ({ ctx, input }) => {
    // slug is the PK → a collision becomes a friendly CONFLICT (instead of a raw Prisma error).
    const existing = await withAccount(
      ctx.accountId,
      (tx) => tx.inviteLink.findUnique({ where: { id: input.slug }, select: { id: true } }),
      ctx.db,
    );
    if (existing) {
      throw new TRPCError({ code: "CONFLICT", message: "slug já em uso." });
    }
    const row = await withAccount(
      ctx.accountId,
      (tx) =>
        tx.inviteLink.create({
          data: {
            id: input.slug,
            accountId: ctx.accountId,
            name: input.name,
            sourceLabel: input.sourceLabel,
            criterion: input.criterion ?? "least_full",
            ...(input.groupIds && input.groupIds.length > 0
              ? { groups: { create: input.groupIds.map((groupId) => ({ groupId })) } }
              : {}),
          },
        }),
      ctx.db,
    );
    return withUrl(row);
  }),

  // ── EDIT (config + re-sync groups) ──────────────────────────────────────────
  update: publicProcedure.input(editInviteInput).mutation(async ({ ctx, input }) => {
    const { id, groupIds, ...rest } = input;
    const row = await withAccount(
      ctx.accountId,
      async (tx) => {
        // re-syncs the group set if it comes in the input (replaces the set).
        if (groupIds) {
          await tx.inviteLinkGroup.deleteMany({ where: { inviteLinkId: id } });
          if (groupIds.length > 0) {
            await tx.inviteLinkGroup.createMany({
              data: groupIds.map((groupId) => ({ inviteLinkId: id, groupId })),
            });
          }
        }
        return tx.inviteLink.update({
          where: { id },
          data: {
            ...(rest.name !== undefined && { name: rest.name }),
            ...(rest.sourceLabel !== undefined && { sourceLabel: rest.sourceLabel }),
            ...(rest.criterion !== undefined && { criterion: rest.criterion }),
          },
        });
      },
      ctx.db,
    );
    return withUrl(row);
  }),

  // ── ENABLE / DISABLE (lifecycle) ────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const row = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.update({
            where: { id: input.id },
            data: { state: "active", disabledAt: null },
          }),
        ctx.db,
      );
      return withUrl(row);
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const row = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.update({
            where: { id: input.id },
            data: { state: "disabled", disabledAt: new Date() },
          }),
        ctx.db,
      );
      return withUrl(row);
    }),

  // ── DELETE = ARCHIVE (soft) ─────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.update({
            where: { id: input.id },
            data: { state: "archived", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── COPY-URL (public address for the front's copy button) ───────────────────
  // The 302 edge lives in apps/redirector; here we only return the link's
  // canonical URL, already validated (exists + not archived).
  copyUrl: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const c = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.findUnique({
            where: { id: input.id },
            select: { id: true, state: true },
          }),
        ctx.db,
      );
      if (!c || c.state === "archived") {
        throw new TRPCError({ code: "NOT_FOUND", message: "link de convite não encontrado" });
      }
      return { url: publicUrl(c.id) };
    }),
});
