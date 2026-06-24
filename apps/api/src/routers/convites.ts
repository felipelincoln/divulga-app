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

import { withConta } from "@divulga/db";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().optional(),
  limite: z.number().int().min(1).max(200).optional(),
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

const criterioConvite = z.enum(["menos_cheio"]);

const criarConviteInput = z.object({
  slug: slugInput,
  nome: z.string().min(1),
  origemLabel: z.string().min(1).optional(),
  criterio: criterioConvite.optional(),
  gruposIds: z.array(z.string().uuid()).optional(),
});

const editarConviteInput = z.object({
  id: z.string().min(1),
  nome: z.string().min(1).optional(),
  origemLabel: z.string().min(1).nullable().optional(),
  criterio: criterioConvite.optional(),
  // re-sincroniza o conjunto de grupos do link quando presente (substitui o set).
  gruposIds: z.array(z.string().uuid()).optional(),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Monta a URL pública de redirect do link (consumida pelo botão "copy-url" do
 * front). A borda 302 vive em apps/redirector; aqui só compomos o endereço a
 * partir do domínio configurado por env (REDIRECTOR_BASE_URL). WIRE-RUNTIME:
 * trocar pelo domínio da conta quando o config expor `redirector_dominio`.
 */
function urlPublica(slug: string): string {
  const base = (process.env.REDIRECTOR_BASE_URL ?? "https://r.divulga.app").replace(/\/+$/, "");
  return `${base}/c/${slug}`;
}

/** Mapeia a row → DTO do contrato (entidade LinkConvite). */
function comUrl<T extends { id: string }>(row: T) {
  return { ...row, urlPublica: urlPublica(row.id) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const convitesRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limite = input?.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.conviteLink.findMany({
            where: { contaId: ctx.contaId, estado: { not: "arquivado" } },
            orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
            take: limite + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
            include: { _count: { select: { grupos: true, cliques: true } } },
          }),
        ctx.db,
      );
      const temMais = rows.length > limite;
      const slice = temMais ? rows.slice(0, limite) : rows;
      return {
        items: slice.map((r) => ({
          ...comUrl(r),
          gruposCount: r._count.grupos,
          cliquesTotal: r._count.cliques,
        })),
        nextCursor: temMais ? slice[slice.length - 1]!.id : undefined,
      };
    }),

  // ── DETALHE (+ grupos do link) ──────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const c = await withConta(
        ctx.contaId,
        (tx) =>
          tx.conviteLink.findUnique({
            where: { id: input.id },
            include: {
              grupos: { include: { grupo: true } },
              _count: { select: { cliques: true } },
            },
          }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "link de convite não encontrado" });
      return {
        ...comUrl(c),
        gruposIds: c.grupos.map((g) => g.grupoId),
        cliquesTotal: c._count.cliques,
      };
    }),

  // ── CRIA (slug escolhido pelo cliente) ──────────────────────────────────────
  create: publicProcedure.input(criarConviteInput).mutation(async ({ ctx, input }) => {
    // slug é PK → colisão vira CONFLICT amigável (em vez de erro Prisma cru).
    const existente = await withConta(
      ctx.contaId,
      (tx) => tx.conviteLink.findUnique({ where: { id: input.slug }, select: { id: true } }),
      ctx.db,
    );
    if (existente) {
      throw new TRPCError({ code: "CONFLICT", message: "slug já em uso." });
    }
    const row = await withConta(
      ctx.contaId,
      (tx) =>
        tx.conviteLink.create({
          data: {
            id: input.slug,
            contaId: ctx.contaId,
            nome: input.nome,
            origemLabel: input.origemLabel,
            criterio: input.criterio ?? "menos_cheio",
            ...(input.gruposIds && input.gruposIds.length > 0
              ? { grupos: { create: input.gruposIds.map((grupoId) => ({ grupoId })) } }
              : {}),
          },
        }),
      ctx.db,
    );
    return comUrl(row);
  }),

  // ── EDITA (config + re-sincroniza grupos) ───────────────────────────────────
  update: publicProcedure.input(editarConviteInput).mutation(async ({ ctx, input }) => {
    const { id, gruposIds, ...rest } = input;
    const row = await withConta(
      ctx.contaId,
      async (tx) => {
        // re-sincroniza o conjunto de grupos se vier no input (substitui o set).
        if (gruposIds) {
          await tx.conviteLinkGrupo.deleteMany({ where: { conviteLinkId: id } });
          if (gruposIds.length > 0) {
            await tx.conviteLinkGrupo.createMany({
              data: gruposIds.map((grupoId) => ({ conviteLinkId: id, grupoId })),
            });
          }
        }
        return tx.conviteLink.update({
          where: { id },
          data: {
            ...(rest.nome !== undefined && { nome: rest.nome }),
            ...(rest.origemLabel !== undefined && { origemLabel: rest.origemLabel }),
            ...(rest.criterio !== undefined && { criterio: rest.criterio }),
          },
        });
      },
      ctx.db,
    );
    return comUrl(row);
  }),

  // ── ENABLE / DISABLE (ciclo de vida) ────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const row = await withConta(
        ctx.contaId,
        (tx) =>
          tx.conviteLink.update({
            where: { id: input.id },
            data: { estado: "ativo", desabilitadoEm: null },
          }),
        ctx.db,
      );
      return comUrl(row);
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const row = await withConta(
        ctx.contaId,
        (tx) =>
          tx.conviteLink.update({
            where: { id: input.id },
            data: { estado: "desabilitado", desabilitadoEm: new Date() },
          }),
        ctx.db,
      );
      return comUrl(row);
    }),

  // ── DELETE = ARQUIVAR (soft) ────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.conviteLink.update({
            where: { id: input.id },
            data: { estado: "arquivado", arquivadoEm: new Date() },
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
      const c = await withConta(
        ctx.contaId,
        (tx) =>
          tx.conviteLink.findUnique({
            where: { id: input.id },
            select: { id: true, estado: true },
          }),
        ctx.db,
      );
      if (!c || c.estado === "arquivado") {
        throw new TRPCError({ code: "NOT_FOUND", message: "link de convite não encontrado" });
      }
      return { url: urlPublica(c.id) };
    }),
});
