// @divulga/api — router DISPARO RÁPIDO (producer 2; web, msg crua).
//
// 03-api-contratos §2. Segue EXATAMENTE o PADRÃO de campanhas.ts:
//   create   → efeitoExternoProcedure (Idempotency-Key = disparo_id). Valida
//              { mensagem (não-vazia ou mídia), gruposIds (≥1), midia? }; delega a
//              acionarDisparoRapido. DisparoInvalidoError → BAD_REQUEST (422-like).
//   list     → histórico paginado { items, nextCursor } (keyset).
//   get      → status agregado { estado, progresso:{n,m}, porGrupo[] }.
//   reverter → mesmo contrato de campanhas.reverter (batch_id = disparo_id).
//   REALTIME → SSE /stream/disparos/:id já existe na fundação (sse.ts).
//
// REGRAS GERAIS (espelhadas dos contratos):
//  - conta_id NUNCA vem do input — sai de ctx.contaId (single-workspace).
//  - toda query de domínio roda sob withConta (RLS por conta).
//  - listas paginadas → { items, nextCursor } (keyset).
//
// disparo_id = idempotency-key (gerada NO CLIENTE antes do 1º POST). A
// idempotência REAL (dedup do efeito) é garantida no domínio (dispararRapido é
// no-op no replay); aqui a borda só impõe a presença da chave (efeitoExterno) e
// a usa como disparoId.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";
import {
  revert as revertDomain,
  InvalidBlastError,
} from "@divulga/domain";

import { router, publicProcedure, externalEffectProcedure } from "../trpc.js";
import { triggerQuickBlast, defaultDeps, revertDeps } from "../acionar.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const mediaInput = z.object({
  type: z.enum(["imagem", "video", "documento"]),
  ref: z.string().min(1),
  mimetype: z.string().optional(),
  caption: z.string().optional(),
});

const createBlastInput = z
  .object({
    message: z.string(),
    groupIds: z.array(z.string().uuid()).min(1),
    media: mediaInput.optional(),
  })
  // espelha a validação do domínio (mensagem não-vazia OU mídia) já na borda.
  .refine((d) => d.message.trim().length > 0 || d.media !== undefined, {
    message: "mensagem vazia e sem mídia",
    path: ["mensagem"],
  });

// ── Helpers ──────────────────────────────────────────────────────────────────

/** PedidoEstado → status por-grupo do contrato (03-api §2). */
function statusPerGroup(
  state: "pendente" | "cancelado" | "entregue" | "nao_entregue",
): "entregue" | "nao_entregue" | "aguardando_cobertura" {
  if (state === "entregue") return "entregue";
  if (state === "nao_entregue" || state === "cancelado") return "nao_entregue";
  // pendente → grupo ainda em espera = não-entregável-ainda (disparo-rapido.md).
  return "aguardando_cobertura";
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const blastRouter = router({
  // ── CREATE (disparo rápido; Idempotency-Key = disparo_id) ───────────────────
  // 202 { disparoId, totalGrupos, aceitos }. Validação no submit: msg não-vazia
  // (ou mídia) + ≥1 grupo; DisparoInvalidoError → BAD_REQUEST (nenhum pedido nasce).
  create: externalEffectProcedure
    .input(createBlastInput)
    .mutation(async ({ ctx, input }) => {
      const deps = defaultDeps(ctx.shopee);
      try {
        const { accepted } = await triggerQuickBlast(
          {
            accountId: ctx.accountId as never,
            blastId: ctx.idempotencyKey as never,
            message: input.message,
            groups: input.groupIds as never,
            ...(input.media ? { media: input.media } : {}),
          },
          deps,
        );
        return {
          blastId: ctx.idempotencyKey,
          totalGroups: input.groupIds.length,
          accepted,
        };
      } catch (err) {
        if (err instanceof InvalidBlastError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  // ── LIST (histórico paginado) ───────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.blast.findMany({
            where: { accountId: ctx.accountId },
            orderBy: [{ createdAt: "desc" }, { blastId: "desc" }],
            take: limit + 1,
            ...(input?.cursor
              ? { cursor: { blastId: input.cursor }, skip: 1 }
              : {}),
            include: { _count: { select: { groups: true } } },
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map((d) => ({
        blastId: d.blastId,
        message: d.message,
        state: d.aggregateStatus,
        totalGroups: d._count.groups,
        createdAt: d.createdAt,
      }));
      return {
        items,
        nextCursor: hasMore ? items[items.length - 1]!.blastId : undefined,
      };
    }),

  // ── GET (status agregado: enviando N/M + por_grupo) ─────────────────────────
  // 03-api §2: { disparoId, mensagem, estado, progresso:{n,m}, porGrupo[] }.
  // n = pedidos terminais (entregue|nao_entregue|cancelado); m = total de grupos.
  get: publicProcedure
    .input(z.object({ blastId: z.string() }))
    .query(async ({ ctx, input }) => {
      const d = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.blast.findUnique({
            where: { blastId: input.blastId },
          }),
        ctx.db,
      );
      if (!d)
        throw new TRPCError({ code: "NOT_FOUND", message: "disparo não encontrado" });

      // batch_id = disparo_id: os pedidos carregam o status por grupo.
      const jobs = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.job.findMany({
            where: { accountId: ctx.accountId, batchId: input.blastId },
            select: { groupId: true, state: true, terminalReason: true },
          }),
        ctx.db,
      );

      const byGroup = jobs.map((p) => ({
        groupId: p.groupId,
        status: statusPerGroup(p.state),
        ...(p.terminalReason ? { reason: p.terminalReason } : {}),
      }));
      const m = byGroup.length;
      const n = jobs.filter((p) => p.state !== "pendente").length;

      return {
        blastId: d.blastId,
        message: d.message,
        state: d.aggregateStatus,
        progress: { n, m },
        byGroup,
      };
    }),

  // ── REVERTER (batch_id = disparo_id; Idempotency-Key; idempotente p/ batch) ──
  // Mesmo contrato de campanhas.reverter. Forçar NÃO se aplica ao disparo rápido.
  // Hooks vivos (fila.cancelar + transportePorChip) vêm da orquestração via
  // `runtimeControlesDaConta` (all-in-one): cancela pendentes E revoga enviados.
  revert: externalEffectProcedure
    .input(z.object({ blastId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // batch_id = disparo_id.
      const r = await revertDomain(revertDeps(ctx), ctx.accountId, input.blastId);
      return r;
    }),
});
