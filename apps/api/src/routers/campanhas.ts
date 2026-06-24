// @divulga/api — router CAMPANHAS (EXEMPLAR).
//
// 03-api-contratos §1. Mostra o PADRÃO completo p/ os agentes da próxima fase
// copiarem: CRUD (list/get/create/update/archive) + ciclo (pause/resume) +
// ingestão por colagem (links) + log + lotes + as 2 ações de controle (forcar
// [Idempotency-Key] + reverter [Idempotency-Key, idempotente por batch_id]).
//
// REGRAS GERAIS espelhadas dos contratos:
//  - conta_id NUNCA vem do input — sai de ctx.contaId (single-workspace).
//  - toda query de domínio roda sob withConta (RLS por conta).
//  - listas paginadas → { items, nextCursor } (keyset).
//  - DELETE = arquivar (soft); NUNCA hard-delete (06-ciclo-vida).
//  - links → relatório-por-linha (nunca tudo-ou-nada): 3 desfechos da resolução.
//
// As ações forcar/reverter usam `efeitoExternoProcedure` (Idempotency-Key
// obrigatório). A RESOLUÇÃO/MONTAGEM real do pedido forçado e os hooks de
// fila/transporte do reverter são runtime das frentes producer/controles:
// marcados // WIRE-RUNTIME, com o esqueleto já no formato do contrato.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withConta } from "@divulga/db";
import { reverter as reverterDominio } from "@divulga/domain";
import type { ReverterDeps } from "@divulga/domain";
import type { Cancelamento } from "@divulga/contracts";

import { router, publicProcedure, efeitoExternoProcedure } from "../trpc.js";
import { acionarColagem } from "../acionar.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limite: z.number().int().min(1).max(200).optional(),
});

const statusCampanha = z.enum(["rascunho", "ativa", "pausada", "arquivada"]);

const previewInput = z
  .object({
    titulo: z.boolean().optional(),
    descricao: z.boolean().optional(),
    imagem: z.enum(["original", "paisagem"]).optional(),
    corFundo: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    modo: z.enum(["card", "midia"]).optional(),
  })
  .optional();

const criarCampanhaInput = z.object({
  nome: z.string().min(1),
  templateId: z.string().uuid().optional(),
  cupomId: z.string().uuid().optional(),
  fonte: z.enum(["grupo_entrada", "colagem"]).optional(),
  fonteConfig: z.record(z.unknown()).optional(),
  gruposAlvoIds: z.array(z.string().uuid()).optional(),
  janela: z.object({ inicio: z.string(), fim: z.string() }).optional(),
  diasSemana: z.array(z.number().int().min(0).max(6)).optional(),
  intervaloMs: z.number().int().positive().optional(),
  cooldownDuracaoOverrideMs: z.number().int().positive().optional(),
  converterAfiliado: z.boolean().optional(),
  preview: previewInput,
});

const editarCampanhaInput = criarCampanhaInput.partial().extend({
  id: z.string().uuid(),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Aplica os campos de preview (achatados no schema da tabela). */
function camposPreview(p?: z.infer<typeof previewInput>) {
  if (!p) return {};
  return {
    ...(p.titulo !== undefined && { previewTitulo: p.titulo }),
    ...(p.descricao !== undefined && { previewDescricao: p.descricao }),
    ...(p.imagem !== undefined && { previewImagem: p.imagem }),
    ...(p.corFundo !== undefined && { previewCorFundo: p.corFundo }),
    ...(p.modo !== undefined && { previewModo: p.modo }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const campanhasRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.extend({ status: statusCampanha.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const limite = input?.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.campanha.findMany({
            where: {
              contaId: ctx.contaId,
              estado: { not: "arquivado" },
              ...(input?.status ? { status: input.status } : {}),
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

  // ── DETALHE (+ log resumido) ────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await withConta(
        ctx.contaId,
        (tx) =>
          tx.campanha.findUnique({
            where: { id: input.id },
            include: { grupos: true, template: true, cupom: true },
          }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "campanha não encontrada" });
      return c;
    }),

  // ── CRIA ────────────────────────────────────────────────────────────────────
  create: publicProcedure
    .input(criarCampanhaInput)
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.campanha.create({
            data: {
              contaId: ctx.contaId,
              nome: input.nome,
              templateId: input.templateId,
              cupomId: input.cupomId,
              fonte: input.fonte ?? "grupo_entrada",
              fonteConfig: input.fonteConfig as never,
              janela: input.janela as never,
              diasSemana: input.diasSemana ?? [],
              intervaloMs: input.intervaloMs,
              cooldownDuracaoOverrideMs: input.cooldownDuracaoOverrideMs,
              converterAfiliado: input.converterAfiliado ?? false,
              ...camposPreview(input.preview),
              ...(input.gruposAlvoIds && input.gruposAlvoIds.length > 0
                ? {
                    grupos: {
                      create: input.gruposAlvoIds.map((grupoId) => ({ grupoId })),
                    },
                  }
                : {}),
            },
          }),
        ctx.db,
      );
    }),

  // ── EDITA ───────────────────────────────────────────────────────────────────
  update: publicProcedure
    .input(editarCampanhaInput)
    .mutation(async ({ ctx, input }) => {
      const { id, gruposAlvoIds, preview, ...rest } = input;
      return withConta(
        ctx.contaId,
        async (tx) => {
          // re-sincroniza grupos-alvo se vier no input (substitui o set).
          if (gruposAlvoIds) {
            await tx.campanhaGrupo.deleteMany({ where: { campanhaId: id } });
            if (gruposAlvoIds.length > 0) {
              await tx.campanhaGrupo.createMany({
                data: gruposAlvoIds.map((grupoId) => ({ campanhaId: id, grupoId })),
              });
            }
          }
          return tx.campanha.update({
            where: { id },
            data: {
              ...(rest.nome !== undefined && { nome: rest.nome }),
              ...(rest.templateId !== undefined && { templateId: rest.templateId }),
              ...(rest.cupomId !== undefined && { cupomId: rest.cupomId }),
              ...(rest.fonte !== undefined && { fonte: rest.fonte }),
              ...(rest.fonteConfig !== undefined && { fonteConfig: rest.fonteConfig as never }),
              ...(rest.janela !== undefined && { janela: rest.janela as never }),
              ...(rest.diasSemana !== undefined && { diasSemana: rest.diasSemana }),
              ...(rest.intervaloMs !== undefined && { intervaloMs: rest.intervaloMs }),
              ...(rest.cooldownDuracaoOverrideMs !== undefined && {
                cooldownDuracaoOverrideMs: rest.cooldownDuracaoOverrideMs,
              }),
              ...(rest.converterAfiliado !== undefined && {
                converterAfiliado: rest.converterAfiliado,
              }),
              ...camposPreview(preview),
            },
          });
        },
        ctx.db,
      );
    }),

  // ── PAUSE / RESUME (status de produção) ─────────────────────────────────────
  pause: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.campanha.update({ where: { id: input.id }, data: { status: "pausada" } }),
        ctx.db,
      );
    }),

  resume: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.campanha.update({ where: { id: input.id }, data: { status: "ativa" } }),
        ctx.db,
      );
    }),

  // ── DELETE = ARQUIVAR (soft) ────────────────────────────────────────────────
  archive: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withConta(
        ctx.contaId,
        (tx) =>
          tx.campanha.update({
            where: { id: input.id },
            data: { estado: "arquivado", status: "arquivada", arquivadoEm: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── LINKS (ingestão manual / colagem) ───────────────────────────────────────
  // Relatório-POR-LINHA (nunca tudo-ou-nada): cada link resolve em 1 dos desfechos.
  links: publicProcedure
    .input(
      z.object({
        id: z.string().uuid(),
        links: z.array(z.string().min(1)).min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // C7 — deps resolvidas POR CONTA dentro de acionarColagem: o ShopeeClient
      // carrega as chaves DA CONTA (estado=ativa → conversão de afiliado real).
      // NÃO passamos ctx.shopee (fachada só-central da request); deixar acionar
      // resolver via depsPadraoDaConta.
      const resultadoPorLinha: Array<{
        link: string;
        status: "valido" | "invalido" | "loja_nao_suportada" | "resolucao_indisponivel";
        produtoId?: string;
        gruposDisparados?: number;
        motivo?: string;
      }> = [];

      for (const link of input.links) {
        try {
          const r = await acionarColagem(ctx.contaId, input.id, link);
          resultadoPorLinha.push({
            link,
            status:
              r.desfecho === "resolvido"
                ? "valido"
                : r.desfecho === "link_invalido"
                  ? "invalido"
                  : "resolucao_indisponivel",
            produtoId: r.produtoCanonicoId,
            gruposDisparados: r.gruposDisparados,
            ...(r.desfecho !== "resolvido" && { motivo: r.desfecho }),
          });
        } catch (err) {
          resultadoPorLinha.push({
            link,
            status: "resolucao_indisponivel",
            motivo: err instanceof Error ? err.message : "erro",
          });
        }
      }
      return { resultadoPorLinha };
    }),

  // ── LOG (status por link postado) ───────────────────────────────────────────
  log: publicProcedure
    .input(z.object({ id: z.string().uuid() }).merge(cursorInput))
    .query(async ({ ctx, input }) => {
      const limite = input.limite ?? 50;
      const rows = await withConta(
        ctx.contaId,
        (tx) =>
          tx.campanhaLinkStatus.findMany({
            where: { contaId: ctx.contaId, campanhaId: input.id },
            orderBy: [{ criadoEm: "desc" }, { id: "desc" }],
            take: limite + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const temMais = rows.length > limite;
      const items = temMais ? rows.slice(0, limite) : rows;
      return {
        items: items.map((r) => ({
          linkId: r.id,
          link: r.linkCru,
          recebidoEm: r.criadoEm,
          status: r.status,
          motivo: r.motivo ?? undefined,
          reacao: r.reacaoAplicada,
          gruposEsperados: r.gruposEsperados,
          gruposTerminais: r.gruposTerminais,
        })),
        nextCursor: temMais ? items[items.length - 1]!.id : undefined,
      };
    }),

  // ── LOTES (batches em execução, p/ reverter) ────────────────────────────────
  // batch_id = campanha_id por disparo da campanha. Expõe os lotes p/ a UI de
  // reverter descobrir o que pode ser desfeito. A agregação fina (estado por
  // lote) é runtime da fila/producer. WIRE-RUNTIME: por ora derivamos do pedido.
  lotes: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      // batch_id de uma campanha = o próprio id (origem=campanha). Agregamos os
      // pedidos por estado p/ a UI saber se há o que reverter.
      const agregado = await withConta(
        ctx.contaId,
        (tx) =>
          tx.pedido.groupBy({
            by: ["estado"],
            where: { contaId: ctx.contaId, batchId: input.id },
            _count: { _all: true },
          }),
        ctx.db,
      );
      const porEstado = Object.fromEntries(
        agregado.map((a) => [a.estado, a._count._all]),
      );
      return {
        items: [
          {
            batchId: input.id,
            porEstado,
            revertivel: (porEstado["pendente"] ?? 0) > 0 || (porEstado["entregue"] ?? 0) > 0,
          },
        ],
      };
    }),

  // ── FORÇAR (Idempotency-Key obrigatório; só campanha) ───────────────────────
  // 03-api §1 Forçar: body { link|link_id, grupos_ids? }. Override por (produto×
  // grupo), idempotente por idempotency_key. A montagem do `post` e a resolução
  // do link→produtoCanonicoId exigem o pipeline producer (resolve+monta) que é
  // runtime: WIRE-RUNTIME marca onde injetar. O domínio `forcar` cuida da reserva
  // forçada + auditoria + bloqueio-por-original-em-voo.
  forcar: efeitoExternoProcedure
    .input(
      z.object({
        id: z.string().uuid(), // campanhaId
        link: z.string().min(1),
        gruposIds: z.array(z.string().uuid()).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // WIRE-RUNTIME: resolver `link` → produtoCanonicoId via @divulga/shopee
      // (getOrCreateProdutoCanonico) e montar o `post` por grupo via montarPost
      // (precisa do CampanhaSnapshot + produto resolvido). O loop abaixo já está
      // no formato do contrato; descomente a fiação quando o resolvedor de forçar
      // estiver exposto pela frente CONTROLES/PRODUCER.
      //
      // for (const grupoId of grupos) {
      //   const r = await forcar({ db: ctx.db }, {
      //     contaId: ctx.contaId, campanhaId: input.id, linkCru: input.link,
      //     produtoCanonicoId, grupoId, idempotencyKey: ctx.idempotencyKey,
      //     quem: "operador", post, rateKey: grupoId, ...
      //   });
      //   ...
      // }
      throw new TRPCError({
        code: "NOT_IMPLEMENTED",
        message:
          "forcar: pendente WIRE-RUNTIME (resolução link→produto + montagem do post). " +
          "Idempotency-Key recebido: " +
          ctx.idempotencyKey,
      });
    }),

  // ── REVERTER (por batch_id; Idempotency-Key; idempotente por batch_id) ──────
  // batch_id = campanha_id. Domínio `reverter` junta cancel (não-despachado) +
  // revoke (enviado) + revogar-ao-confirmar (em voo). Precisa de hooks de runtime
  // (fila.cancelar, transportePorChip, jidDoGrupo): WIRE-RUNTIME stubs abaixo
  // mantêm o contrato; relatório vazio até a fiação.
  reverter: efeitoExternoProcedure
    .input(z.object({ batchId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      // WIRE-RUNTIME: estes 3 hooks vêm das frentes fila/transporte. Stubs
      // conservadores (no-op) → todo pedido vira "nao_acionavel" até a fiação,
      // sem efeito destrutivo. Trocar pelos hooks reais (criarFila / mapa
      // chip→Transport / jid do grupo) liga o reverter de verdade.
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
      const r = await reverterDominio(deps, ctx.contaId, input.batchId);
      return r;
    }),
});
