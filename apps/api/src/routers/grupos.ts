// @divulga/api — router GRUPOS.
//
// 03-api-contratos §4. Entidade Grupo é a VISÃO GLOBAL reconciliada pelo
// discovery do transporte; criação é SÓ via discovery (sem POST manual). Aqui
// vivem: o ciclo-de-vida manual do grupo (PATCH/marcar-curado/arquivar +
// enable/disable) e a CURADORIA POR CHIP (chip×grupo.podeEnviar — GET/PUT).
//
// REGRAS GERAIS espelhadas dos exemplares (campanhas.ts / chips.ts):
//  - conta_id NUNCA vem do input — sai de ctx.contaId (single-workspace).
//  - toda query de domínio roda sob withConta (RLS por conta).
//  - listas paginadas → { items, nextCursor } (keyset).
//  - DELETE/arquivar = soft (estado=arquivado); NUNCA hard-delete (06-ciclo-vida).
//
// O grupo tem DOIS ciclos ortogonais (schema): `membership` (GrupoMembership,
// dirigido pelo discovery) e `estado` (EstadoCiclo, dirigido pelo usuário). O
// filtro/marcar-curado opera sobre `membership`; arquivar/enable/disable sobre
// `estado`. A curadoria é a relação ChipGrupo.podeEnviar.
//
// rediscover depende do groupFetchAllParticipating no próximo open do socket
// (frente transporte): // WIRE-RUNTIME — aqui só sinalizamos o pedido.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";
import { resyncAccountGroups } from "@divulga/workers";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const lifecycleState = z.enum(["ativo", "desabilitado", "arquivado"]);
const membership = z.enum([
  "descoberto",
  "ativo",
  "saiu",
  "cheio",
  "curado",
  "inelegivel",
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
  // ── LISTA GLOBAL (reconciliada, paginada) ───────────────────────────────────
  list: publicProcedure
    .input(
      cursorInput
        .extend({
          state: lifecycleState.optional(),
          membership: membership.optional(),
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
              // por padrão esconde arquivados; filtro explícito sobrepõe.
              ...(input?.state
                ? { state: input.state }
                : { state: { not: "arquivado" } }),
              ...(input?.membership ? { membership: input.membership } : {}),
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

  // ── DETALHE (+ qual chip atende + métricas resumidas) ───────────────────────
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
              assignment: true, // chip preferido/fallback (read-only, da orquestração)
              chipGroups: true, // curadoria por chip (podeEnviar/isAdmin/participa)
            },
          }),
        ctx.db,
      );
      if (!g) throw new TRPCError({ code: "NOT_FOUND", message: "grupo não encontrado" });
      return g;
    }),

  // ── EDITA (PATCH parcial — só colunas reais do schema) ──────────────────────
  // Atribuição (chip_atual/coberto) é read-only (vem da orquestração); aqui o
  // usuário só ajusta o que lhe pertence: habilitado + preferência de chip.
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

  // ── MARCAR CURADO (ciclo de membership manual) ──────────────────────────────
  markCurated: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: { membership: "curado" },
          }),
        ctx.db,
      );
    }),

  // ── ARQUIVAR = soft delete (ciclo de vida do usuário) ───────────────────────
  archive: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: { state: "arquivado", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE (ciclo de vida — desativado não recebe envios) ─────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.group.update({
            where: { id: input.id },
            data: { state: "ativo", disabledAt: null },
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
            data: { state: "desabilitado", disabledAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── RESSINCRONIZAR — botão "Atualizar" (re-fetch grupos+membros + reaper) ────
  // Snapshot COMPLETO por chip vivo + reconcilia: pega grupo NOVO, atualiza a
  // contagem de membros e REAPA grupo que o chip deixou. No all-in-one alcança os
  // sockets vivos; em deploy split é no-op (chips:0). §refresh-membros.
  resync: publicProcedure.mutation(async ({ ctx }) => {
    return resyncAccountGroups(ctx.accountId);
  }),

  // ── CURADORIA POR CHIP — GET (grupos do snapshot do chip) ───────────────────
  // 03-api §4: GET /chips/:id/grupos → [{ grupoId, jid, subject, podeEnviar }].
  // A curadoria vive na relação chip×grupo (ChipGrupo.podeEnviar).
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

  // ── CURADORIA POR CHIP — PUT (substitui o set de podeEnviar) ────────────────
  // 03-api §4: PUT /chips/:id/grupos. Curadoria = elegibilidade (NÃO atribuição,
  // que é runtime read-only). Aplica podeEnviar item-a-item sobre as relações
  // existentes do chip (relações nascem do discovery — não criamos aqui).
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

  // ── REDISCOVER (re-lê groupFetchAllParticipating no próximo open) ───────────
  // WIRE-RUNTIME: o discovery real roda na frente TRANSPORTE (hook onGroups do
  // socket vivo). Aqui só registramos o pedido; a reconciliação chega via
  // discovery. Mantém o contrato POST /chips/:id/grupos/rediscover.
  rediscover: publicProcedure
    .input(z.object({ id: z.string().uuid() })) // chipId
    .mutation(async ({ ctx, input }) => {
      // garante que o chip existe nesta conta antes de sinalizar.
      const chip = await withAccount(
        ctx.accountId,
        (tx) => tx.chip.findUnique({ where: { id: input.id }, select: { id: true } }),
        ctx.db,
      );
      if (!chip) throw new TRPCError({ code: "NOT_FOUND", message: "chip não encontrado" });
      // WIRE-RUNTIME: enfileirar groupFetchAllParticipating no próximo open do
      // transporte do chip e reconciliar Grupo/ChipGrupo a partir do snapshot.
      return { requested: true, chipId: input.id };
    }),
});
