// @divulga/api — INVITES router / capture router.
//
// 03-api-contratos §9. CRUD of the invite links (InviteLink) + lifecycle
// (enable/disable) + copy-url. Each link has its OWN subset of groups
// (InviteLinkGroup) and a routing criterion (least_full).
//
// THIN CALLER: this router owns NO data access — it delegates every operation to
// @divulga/domain's InviteLinkStore (the single WRITE owner of invite_link +
// invite_link_group). It only does HTTP-shape concerns: input validation, the
// public-URL composition (presentation, env-derived), and mapping the store's typed
// InviteLinkError to the right tRPC code. The routing (302 + optimistic reservation
// + invite cache) lives in the domain Router, served by apps/redirector.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { InviteLinkStore, InviteLinkError, renderInviteLanding } from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

// The InviteLink `id` IS the slug (account subdomain/path). No default in the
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
  landingMode: z.boolean().optional(),
});

const editInviteInput = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  sourceLabel: z.string().min(1).nullable().optional(),
  criterion: inviteCriterion.optional(),
  // re-syncs the link's group set when present (replaces the set).
  groupIds: z.array(z.string().uuid()).optional(),
  landingMode: z.boolean().optional(),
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

/** Maps a store view/row → DTO with the public URL appended. */
function withUrl<T extends { id: string }>(row: T): T & { publicUrl: string } {
  return { ...row, publicUrl: publicUrl(row.id) };
}

/** Maps the store's typed error to the right tRPC code; re-throws anything else. */
function mapInviteError(e: unknown): never {
  if (e instanceof InviteLinkError) {
    throw new TRPCError({
      code: e.code === "slug_taken" ? "CONFLICT" : "BAD_REQUEST",
      message: e.message,
    });
  }
  throw e;
}

const notFound = () =>
  new TRPCError({ code: "NOT_FOUND", message: "link de convite não encontrado" });

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const invitesRouter = router({
  // ── LIST ───────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const { items, nextCursor } = await store.list(ctx.accountId, {
        cursor: input?.cursor,
        limit: input?.limit ?? 50,
      });
      return { items: items.map(withUrl), nextCursor };
    }),

  // ── DETAIL (+ the link's groups + click total) ──────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const detail = await store.get(ctx.accountId, input.id);
      if (!detail) throw notFound();
      return withUrl(detail);
    }),

  // ── SLUG AVAILABILITY (live check while typing in the create form) ──────────
  // The slug is the PK, so an archived link still reserves it → not available.
  slugAvailable: publicProcedure
    .input(z.object({ slug: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const existing = await store.get(ctx.accountId, input.slug);
      return { available: existing === null };
    }),

  // ── CREATE (slug chosen by the client) ──────────────────────────────────────
  create: publicProcedure.input(createInviteInput).mutation(async ({ ctx, input }) => {
    const store = new InviteLinkStore({ db: ctx.db });
    try {
      const view = await store.create(ctx.accountId, {
        id: input.slug,
        name: input.name,
        groupIds: input.groupIds ?? [],
        criterion: input.criterion,
        sourceLabel: input.sourceLabel,
        landingMode: input.landingMode,
      });
      return withUrl(view);
    } catch (e) {
      mapInviteError(e);
    }
  }),

  // ── EDIT (config + re-sync groups, preserving estimated_space) ───────────────
  update: publicProcedure.input(editInviteInput).mutation(async ({ ctx, input }) => {
    const { id, groupIds, ...rest } = input;
    const store = new InviteLinkStore({ db: ctx.db });
    try {
      const view = await store.updateWithGroups(ctx.accountId, id, rest, groupIds);
      if (!view) throw notFound();
      return withUrl(view);
    } catch (e) {
      mapInviteError(e);
    }
  }),

  // ── ENABLE / DISABLE (lifecycle) ────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const view = await store.enable(ctx.accountId, input.id);
      if (!view) throw notFound();
      return withUrl(view);
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const view = await store.disable(ctx.accountId, input.id);
      if (!view) throw notFound();
      return withUrl(view);
    }),

  // ── DELETE = ARCHIVE (soft) ─────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const view = await store.archive(ctx.accountId, input.id);
      if (!view) throw notFound();
      return withUrl(view);
    }),

  // ── COPY-URL (public address for the front's copy button) ───────────────────
  // The 302 edge lives in apps/redirector; here we only return the link's canonical
  // URL, already validated (exists + not archived).
  copyUrl: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const detail = await store.get(ctx.accountId, input.id);
      if (!detail || detail.state === "archived") throw notFound();
      return { url: publicUrl(detail.id) };
    }),

  // ── LANDING PREVIEW (in-app) ────────────────────────────────────────────────
  // Returns the exact HTML the public landing page will render (preview mode: the
  // "continue" button is inert), so the web can show it in an iframe. Same render
  // (@divulga/domain renderInviteLanding) the redirector serves — single source.
  previewLanding: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const store = new InviteLinkStore({ db: ctx.db });
      const detail = await store.get(ctx.accountId, input.id);
      if (!detail) throw notFound();
      const info = await store.peekLandingGroup(ctx.accountId, input.id);
      const html = renderInviteLanding({
        groupName: info?.groupName ?? null,
        members: info?.members ?? null,
        continueUrl: "#",
        preview: true,
      });
      return { html };
    }),
});
