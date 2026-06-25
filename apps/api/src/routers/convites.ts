// @divulga/api — router CONVITES / roteador de captação.
//
// 03-api-contratos §9. CRUD dos links de convite (ConviteLink) + ciclo de vida
// (enable/disable) + copy-url. Cada link tem seu PRÓPRIO subconjunto de grupos
// (ConviteLinkGrupo) e um critério de roteamento (menos_cheio).
//
// REGRAS GERAIS espelhadas dos contratos (ver campanhas.ts, o EXEMPLAR):
//  - conta_id NUNCA vem do input — sai de ctx.contaId (single-workspace).
//  - toda query de domínio roda sob withConta (RLS por conta).
//  - listas paginadas → { items, nextCursor } (keyset).
//  - DELETE = arquivar (soft); NUNCA hard-delete (06-ciclo-vida).
//
// O roteamento (302 + reserva otimista + invite_cache) vive em @divulga/domain
// (roteador) e é servido pela borda pública (apps/redirector). Este router só
// faz o CRUD da entidade ConviteLink; só os AGREGADOS de clique aparecem em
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

// O `id` do ConviteLink É o slug (subdomínio/path da conta). Sem default no
// schema → o cliente escolhe (slug legível); validamos o formato aqui.
const slugInput = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, {
    message: "slug: minúsculas, dígitos e hífens (sem hífen inicial).",
  });

const inviteCriterion = z.enum(["menos_cheio"]);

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
  // re-sincroniza o conjunto de grupos do link quando presente (substitui o set).
  groupIds: z.array(z.string().uuid()).optional(),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Monta a URL pública de redirect do link (consumida pelo botão "copy-url" do
 * front). A borda 302 vive em apps/redirector; aqui só compomos o endereço a
 * partir do domínio configurado por env (REDIRECTOR_BASE_URL). WIRE-RUNTIME:
 * trocar pelo domínio da conta quando o config expor `redirector_dominio`.
 */
function publicUrl(slug: string): string {
  const base = (process.env.REDIRECTOR_BASE_URL ?? "https://r.divulga.app").replace(/\/+$/, "");
  return `${base}/c/${slug}`;
}

/** Mapeia a row → DTO do contrato (entidade LinkConvite). */
function withUrl<T extends { id: string }>(row: T) {
  return { ...row, publicUrl: publicUrl(row.id) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const invitesRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.findMany({
            where: { accountId: ctx.accountId, state: { not: "arquivado" } },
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

  // ── DETALHE (+ grupos do link) ──────────────────────────────────────────────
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

  // ── CRIA (slug escolhido pelo cliente) ──────────────────────────────────────
  create: publicProcedure.input(createInviteInput).mutation(async ({ ctx, input }) => {
    // slug é PK → colisão vira CONFLICT amigável (em vez de erro Prisma cru).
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
            criterion: input.criterion ?? "menos_cheio",
            ...(input.groupIds && input.groupIds.length > 0
              ? { groups: { create: input.groupIds.map((groupId) => ({ groupId })) } }
              : {}),
          },
        }),
      ctx.db,
    );
    return withUrl(row);
  }),

  // ── EDITA (config + re-sincroniza grupos) ───────────────────────────────────
  update: publicProcedure.input(editInviteInput).mutation(async ({ ctx, input }) => {
    const { id, groupIds, ...rest } = input;
    const row = await withAccount(
      ctx.accountId,
      async (tx) => {
        // re-sincroniza o conjunto de grupos se vier no input (substitui o set).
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

  // ── ENABLE / DISABLE (ciclo de vida) ────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const row = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.update({
            where: { id: input.id },
            data: { state: "ativo", disabledAt: null },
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
            data: { state: "desabilitado", disabledAt: new Date() },
          }),
        ctx.db,
      );
      return withUrl(row);
    }),

  // ── DELETE = ARQUIVAR (soft) ────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.inviteLink.update({
            where: { id: input.id },
            data: { state: "arquivado", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── COPY-URL (endereço público p/ o botão de copiar do front) ───────────────
  // A borda 302 vive em apps/redirector; aqui só devolvemos a URL canônica do
  // link já validada (existe + não arquivado).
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
      if (!c || c.state === "arquivado") {
        throw new TRPCError({ code: "NOT_FOUND", message: "link de convite não encontrado" });
      }
      return { url: publicUrl(c.id) };
    }),
});
