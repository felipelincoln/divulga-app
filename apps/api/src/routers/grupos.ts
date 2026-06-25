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

import { withConta } from "@divulga/db";
import { ressincronizarGruposDaConta } from "@divulga/workers";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limite: z.number().int().min(1).max(200).optional(),
});

const estadoCiclo = z.enum(["ativo", "desabilitado", "arquivado"]);
const membership = z.enum([
  "descoberto",
  "ativo",
  "saiu",
  "cheio",
  "curado",
  "inelegivel",
]);

const editarGrupoInput = z.object({
  id: z.string().uuid(),
  habilitado: z.boolean().optional(),
  chipPreferidoId: z.string().uuid().nullable().optional(),
});

const curarChipInput = z.object({
  id: z.string().uuid(), // chipId
  grupos: z.array(
    z.object({
      grupoId: z.string().uuid(),
      podeEnviar: z.boolean(),
    }),
  ),
});

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const gruposRouter = router({
  // ── LISTA GLOBAL (reconciliada, paginada) ───────────────────────────────────
  list: publicProcedure
    .input(
      cursorInput
        .extend({
          estado: estadoCiclo.optional(),
          membership: membership.optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const limite = input?.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.grupo.findMany({
            where: {
              contaId: ctx.contaId,
              // por padrão esconde arquivados; filtro explícito sobrepõe.
              ...(input?.estado
                ? { estado: input.estado }
                : { estado: { not: "arquivado" } }),
              ...(input?.membership ? { membership: input.membership } : {}),
            },
            orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
            take: limite + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const temMais = rows.length > limite;
      const items = temMais ? rows.slice(0, limite) : rows;
      return {
        items,
        nextCursor: temMais ? items[items.length - 1]!.id : undefined,
      };
    }),

  // ── DETALHE (+ qual chip atende + métricas resumidas) ───────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const g = await withConta(
        ctx.contaId,
        (tx) =>
          tx.grupo.findUnique({
            where: { id: input.id },
            include: {
              chipPreferido: true,
              atribuicao: true, // chip preferido/fallback (read-only, da orquestração)
              chipGrupos: true, // curadoria por chip (podeEnviar/isAdmin/participa)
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
    .input(editarGrupoInput)
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.grupo.update({
            where: { id: input.id },
            data: {
              ...(input.habilitado !== undefined && { habilitado: input.habilitado }),
              ...(input.chipPreferidoId !== undefined && {
                chipPreferidoId: input.chipPreferidoId,
              }),
            },
          }),
        ctx.db,
      );
    }),

  // ── MARCAR CURADO (ciclo de membership manual) ──────────────────────────────
  marcarCurado: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.grupo.update({
            where: { id: input.id },
            data: { membership: "curado" },
          }),
        ctx.db,
      );
    }),

  // ── ARQUIVAR = soft delete (ciclo de vida do usuário) ───────────────────────
  arquivar: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.grupo.update({
            where: { id: input.id },
            data: { estado: "arquivado", arquivadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE (ciclo de vida — desativado não recebe envios) ─────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.grupo.update({
            where: { id: input.id },
            data: { estado: "ativo", desabilitadoEm: null },
          }),
        ctx.db,
      );
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.grupo.update({
            where: { id: input.id },
            data: { estado: "desabilitado", desabilitadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── RESSINCRONIZAR — botão "Atualizar" (re-fetch grupos+membros + reaper) ────
  // Snapshot COMPLETO por chip vivo + reconcilia: pega grupo NOVO, atualiza a
  // contagem de membros e REAPA grupo que o chip deixou. No all-in-one alcança os
  // sockets vivos; em deploy split é no-op (chips:0). §refresh-membros.
  ressincronizar: publicProcedure.mutation(async ({ ctx }) => {
    return ressincronizarGruposDaConta(ctx.contaId);
  }),

  // ── CURADORIA POR CHIP — GET (grupos do snapshot do chip) ───────────────────
  // 03-api §4: GET /chips/:id/grupos → [{ grupoId, jid, subject, podeEnviar }].
  // A curadoria vive na relação chip×grupo (ChipGrupo.podeEnviar).
  gruposDoChip: publicProcedure
    .input(z.object({ id: z.string().uuid() })) // chipId
    .query(async ({ ctx, input }) => {
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.chipGrupo.findMany({
            where: { contaId: ctx.contaId, chipId: input.id },
            include: { grupo: { select: { jid: true, subject: true } } },
            orderBy: { criadoEm: "desc" },
          }),
        ctx.db,
      );
      return {
        items: rows.map((r) => ({
          grupoId: r.grupoId,
          jid: r.grupo.jid,
          subject: r.grupo.subject,
          podeEnviar: r.podeEnviar,
          isAdmin: r.isAdmin,
          participa: r.participa,
        })),
      };
    }),

  // ── CURADORIA POR CHIP — PUT (substitui o set de podeEnviar) ────────────────
  // 03-api §4: PUT /chips/:id/grupos. Curadoria = elegibilidade (NÃO atribuição,
  // que é runtime read-only). Aplica podeEnviar item-a-item sobre as relações
  // existentes do chip (relações nascem do discovery — não criamos aqui).
  curarChip: publicProcedure
    .input(curarChipInput)
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        async (tx) => {
          for (const item of input.grupos) {
            await tx.chipGrupo.updateMany({
              where: {
                contaId: ctx.contaId,
                chipId: input.id,
                grupoId: item.grupoId,
              },
              data: { podeEnviar: item.podeEnviar },
            });
          }
          const atualizados = await tx.chipGrupo.findMany({
            where: { contaId: ctx.contaId, chipId: input.id },
            select: { grupoId: true, podeEnviar: true },
          });
          return { items: atualizados };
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
      const chip = await withConta(
        ctx.contaId,
        (tx) => tx.chip.findUnique({ where: { id: input.id }, select: { id: true } }),
        ctx.db,
      );
      if (!chip) throw new TRPCError({ code: "NOT_FOUND", message: "chip não encontrado" });
      // WIRE-RUNTIME: enfileirar groupFetchAllParticipating no próximo open do
      // transporte do chip e reconciliar Grupo/ChipGrupo a partir do snapshot.
      return { solicitado: true, chipId: input.id };
    }),
});
