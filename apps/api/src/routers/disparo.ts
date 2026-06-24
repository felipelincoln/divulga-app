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

import { withConta } from "@divulga/db";
import {
  reverter as reverterDominio,
  DisparoInvalidoError,
} from "@divulga/domain";
import type { ReverterDeps } from "@divulga/domain";
import type { Cancelamento } from "@divulga/contracts";

import { router, publicProcedure, efeitoExternoProcedure } from "../trpc.js";
import { acionarDisparoRapido, depsPadrao } from "../acionar.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().optional(),
  limite: z.number().int().min(1).max(200).optional(),
});

const midiaInput = z.object({
  tipo: z.enum(["imagem", "video", "documento"]),
  ref: z.string().min(1),
  mimetype: z.string().optional(),
  caption: z.string().optional(),
});

const criarDisparoInput = z
  .object({
    mensagem: z.string(),
    gruposIds: z.array(z.string().uuid()).min(1),
    midia: midiaInput.optional(),
  })
  // espelha a validação do domínio (mensagem não-vazia OU mídia) já na borda.
  .refine((d) => d.mensagem.trim().length > 0 || d.midia !== undefined, {
    message: "mensagem vazia e sem mídia",
    path: ["mensagem"],
  });

// ── Helpers ──────────────────────────────────────────────────────────────────

/** PedidoEstado → status por-grupo do contrato (03-api §2). */
function statusPorGrupo(
  estado: "pendente" | "cancelado" | "entregue" | "nao_entregue",
): "entregue" | "nao_entregue" | "aguardando_cobertura" {
  if (estado === "entregue") return "entregue";
  if (estado === "nao_entregue" || estado === "cancelado") return "nao_entregue";
  // pendente → grupo ainda em espera = não-entregável-ainda (disparo-rapido.md).
  return "aguardando_cobertura";
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const disparoRouter = router({
  // ── CREATE (disparo rápido; Idempotency-Key = disparo_id) ───────────────────
  // 202 { disparoId, totalGrupos, aceitos }. Validação no submit: msg não-vazia
  // (ou mídia) + ≥1 grupo; DisparoInvalidoError → BAD_REQUEST (nenhum pedido nasce).
  create: efeitoExternoProcedure
    .input(criarDisparoInput)
    .mutation(async ({ ctx, input }) => {
      const deps = depsPadrao(ctx.shopee);
      try {
        const { aceitos } = await acionarDisparoRapido(
          {
            contaId: ctx.contaId as never,
            disparoId: ctx.idempotencyKey as never,
            mensagem: input.mensagem,
            grupos: input.gruposIds as never,
            ...(input.midia ? { midia: input.midia } : {}),
          },
          deps,
        );
        return {
          disparoId: ctx.idempotencyKey,
          totalGrupos: input.gruposIds.length,
          aceitos,
        };
      } catch (err) {
        if (err instanceof DisparoInvalidoError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  // ── LIST (histórico paginado) ───────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limite = input?.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.disparo.findMany({
            where: { contaId: ctx.contaId },
            orderBy: [{ criadoEm: "desc" }, { disparoId: "desc" }],
            take: limite + 1,
            ...(input?.cursor
              ? { cursor: { disparoId: input.cursor }, skip: 1 }
              : {}),
            include: { _count: { select: { grupos: true } } },
          }),
        ctx.db,
      );
      const temMais = rows.length > limite;
      const items = (temMais ? rows.slice(0, limite) : rows).map((d) => ({
        disparoId: d.disparoId,
        mensagem: d.mensagem,
        estado: d.statusAgregado,
        totalGrupos: d._count.grupos,
        criadoEm: d.criadoEm,
      }));
      return {
        items,
        nextCursor: temMais ? items[items.length - 1]!.disparoId : undefined,
      };
    }),

  // ── GET (status agregado: enviando N/M + por_grupo) ─────────────────────────
  // 03-api §2: { disparoId, mensagem, estado, progresso:{n,m}, porGrupo[] }.
  // n = pedidos terminais (entregue|nao_entregue|cancelado); m = total de grupos.
  get: publicProcedure
    .input(z.object({ disparoId: z.string() }))
    .query(async ({ ctx, input }) => {
      const d = await withConta(
        ctx.contaId,
        (tx) =>
          tx.disparo.findUnique({
            where: { disparoId: input.disparoId },
          }),
        ctx.db,
      );
      if (!d)
        throw new TRPCError({ code: "NOT_FOUND", message: "disparo não encontrado" });

      // batch_id = disparo_id: os pedidos carregam o status por grupo.
      const pedidos = await withConta(
        ctx.contaId,
        (tx) =>
          tx.pedido.findMany({
            where: { contaId: ctx.contaId, batchId: input.disparoId },
            select: { grupoId: true, estado: true, terminalMotivo: true },
          }),
        ctx.db,
      );

      const porGrupo = pedidos.map((p) => ({
        grupoId: p.grupoId,
        status: statusPorGrupo(p.estado),
        ...(p.terminalMotivo ? { motivo: p.terminalMotivo } : {}),
      }));
      const m = porGrupo.length;
      const n = pedidos.filter((p) => p.estado !== "pendente").length;

      return {
        disparoId: d.disparoId,
        mensagem: d.mensagem,
        estado: d.statusAgregado,
        progresso: { n, m },
        porGrupo,
      };
    }),

  // ── REVERTER (batch_id = disparo_id; Idempotency-Key; idempotente p/ batch) ──
  // Mesmo contrato de campanhas.reverter. Forçar NÃO se aplica ao disparo rápido.
  // WIRE-RUNTIME: os 3 hooks (fila.cancelar / transportePorChip / jidDoGrupo)
  // vêm das frentes fila/transporte; stubs conservadores (no-op) mantêm o
  // contrato sem efeito destrutivo até a fiação real.
  reverter: efeitoExternoProcedure
    .input(z.object({ disparoId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const deps: ReverterDeps = {
        db: ctx.db,
        fila: {
          // WIRE-RUNTIME: adaptar criarFila(...).cancelar (assinatura ContaId).
          async cancelar(_contaId: string, _alvo: Cancelamento) {
            return { cancelados: [], ignorados: [] };
          },
        },
        // WIRE-RUNTIME: mapa chipId → Transport vivo (camada de transporte).
        transportePorChip: () => null,
        // WIRE-RUNTIME: lookup jid do grupo (Grupo.jid).
        jidDoGrupo: async (grupoId: string) => {
          const g = await withConta(
            ctx.contaId,
            (tx) => tx.grupo.findUnique({ where: { id: grupoId }, select: { jid: true } }),
            ctx.db,
          );
          return g?.jid ?? null;
        },
        notif: ctx.notif,
      };
      // batch_id = disparo_id.
      const r = await reverterDominio(deps, ctx.contaId, input.disparoId);
      return r;
    }),
});
