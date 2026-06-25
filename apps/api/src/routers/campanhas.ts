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

import { withAccount } from "@divulga/db";
import { revert as revertDomain } from "@divulga/domain";

import { router, publicProcedure, externalEffectProcedure } from "../trpc.js";
import { triggerPaste, revertDeps, forceLink } from "../acionar.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const campaignStatus = z.enum(["rascunho", "ativa", "pausada", "arquivada"]);

const previewInput = z
  .object({
    title: z.boolean().optional(),
    description: z.boolean().optional(),
    image: z.enum(["original", "paisagem"]).optional(),
    backgroundColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    mode: z.enum(["card", "midia"]).optional(),
  })
  .optional();

const createCampaignInput = z.object({
  name: z.string().min(1),
  templateId: z.string().uuid().optional(),
  couponId: z.string().uuid().optional(),
  source: z.enum(["grupo_entrada", "colagem"]).optional(),
  sourceConfig: z.record(z.unknown()).optional(),
  targetGroupIds: z.array(z.string().uuid()).optional(),
  window: z.object({ start: z.string(), end: z.string() }).optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  intervalMs: z.number().int().positive().optional(),
  cooldownDurationOverrideMs: z.number().int().positive().optional(),
  convertAffiliate: z.boolean().optional(),
  preview: previewInput,
});

const editCampaignInput = createCampaignInput.partial().extend({
  id: z.string().uuid(),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Aplica os campos de preview (achatados no schema da tabela). */
function previewFields(p?: z.infer<typeof previewInput>) {
  if (!p) return {};
  return {
    ...(p.title !== undefined && { previewTitle: p.title }),
    ...(p.description !== undefined && { previewDescription: p.description }),
    ...(p.image !== undefined && { previewImage: p.image }),
    ...(p.backgroundColor !== undefined && { previewBackgroundColor: p.backgroundColor }),
    ...(p.mode !== undefined && { previewMode: p.mode }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const campaignsRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.extend({ status: campaignStatus.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.findMany({
            where: {
              accountId: ctx.accountId,
              state: { not: "arquivado" },
              ...(input?.status ? { status: input.status } : {}),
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

  // ── DETALHE (+ log resumido) ────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.findUnique({
            where: { id: input.id },
            include: { groups: true, template: true, coupon: true },
          }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "campanha não encontrada" });
      return c;
    }),

  // ── CRIA ────────────────────────────────────────────────────────────────────
  create: publicProcedure
    .input(createCampaignInput)
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.create({
            data: {
              accountId: ctx.accountId,
              name: input.name,
              templateId: input.templateId,
              couponId: input.couponId,
              source: input.source ?? "grupo_entrada",
              sourceConfig: input.sourceConfig as never,
              window: input.window as never,
              daysOfWeek: input.daysOfWeek ?? [],
              intervalMs: input.intervalMs,
              cooldownDurationOverrideMs: input.cooldownDurationOverrideMs,
              convertAffiliate: input.convertAffiliate ?? false,
              ...previewFields(input.preview),
              ...(input.targetGroupIds && input.targetGroupIds.length > 0
                ? {
                    groups: {
                      create: input.targetGroupIds.map((groupId) => ({ groupId })),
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
    .input(editCampaignInput)
    .mutation(async ({ ctx, input }) => {
      const { id, targetGroupIds, preview, ...rest } = input;
      return withAccount(
        ctx.accountId,
        async (tx) => {
          // re-sincroniza grupos-alvo se vier no input (substitui o set).
          if (targetGroupIds) {
            await tx.campaignGroup.deleteMany({ where: { campaignId: id } });
            if (targetGroupIds.length > 0) {
              await tx.campaignGroup.createMany({
                data: targetGroupIds.map((groupId) => ({ campaignId: id, groupId })),
              });
            }
          }
          return tx.campaign.update({
            where: { id },
            data: {
              ...(rest.name !== undefined && { name: rest.name }),
              ...(rest.templateId !== undefined && { templateId: rest.templateId }),
              ...(rest.couponId !== undefined && { couponId: rest.couponId }),
              ...(rest.source !== undefined && { source: rest.source }),
              ...(rest.sourceConfig !== undefined && { sourceConfig: rest.sourceConfig as never }),
              ...(rest.window !== undefined && { window: rest.window as never }),
              ...(rest.daysOfWeek !== undefined && { daysOfWeek: rest.daysOfWeek }),
              ...(rest.intervalMs !== undefined && { intervalMs: rest.intervalMs }),
              ...(rest.cooldownDurationOverrideMs !== undefined && {
                cooldownDurationOverrideMs: rest.cooldownDurationOverrideMs,
              }),
              ...(rest.convertAffiliate !== undefined && {
                convertAffiliate: rest.convertAffiliate,
              }),
              ...previewFields(preview),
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
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.update({ where: { id: input.id }, data: { status: "pausada" } }),
        ctx.db,
      );
    }),

  resume: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.update({ where: { id: input.id }, data: { status: "ativa" } }),
        ctx.db,
      );
    }),

  // ── DELETE = ARQUIVAR (soft) ────────────────────────────────────────────────
  archive: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaign.update({
            where: { id: input.id },
            data: { state: "arquivado", status: "arquivada", archivedAt: new Date() },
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
      const resultPerLine: Array<{
        link: string;
        status: "valido" | "invalido" | "loja_nao_suportada" | "resolucao_indisponivel";
        productId?: string;
        firedGroups?: number;
        reason?: string;
      }> = [];

      for (const link of input.links) {
        try {
          const r = await triggerPaste(ctx.accountId, input.id, link);
          resultPerLine.push({
            link,
            status:
              r.outcome === "resolvido"
                ? "valido"
                : r.outcome === "link_invalido"
                  ? "invalido"
                  : "resolucao_indisponivel",
            productId: r.canonicalProductId,
            firedGroups: r.firedGroups,
            ...(r.outcome !== "resolvido" && { reason: r.outcome }),
          });
        } catch (err) {
          resultPerLine.push({
            link,
            status: "resolucao_indisponivel",
            reason: err instanceof Error ? err.message : "erro",
          });
        }
      }
      return { resultPerLine };
    }),

  // ── LOG (status por link postado) ───────────────────────────────────────────
  log: publicProcedure
    .input(z.object({ id: z.string().uuid() }).merge(cursorInput))
    .query(async ({ ctx, input }) => {
      const limit = input.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.campaignLinkStatus.findMany({
            where: { accountId: ctx.accountId, campaignId: input.id },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return {
        items: items.map((r) => ({
          linkId: r.id,
          link: r.rawLink,
          receivedAt: r.createdAt,
          status: r.status,
          reason: r.reason ?? undefined,
          reaction: r.reactionApplied,
          expectedGroups: r.expectedGroups,
          terminalGroups: r.terminalGroups,
        })),
        nextCursor: hasMore ? items[items.length - 1]!.id : undefined,
      };
    }),

  // ── LOTES (batches em execução, p/ reverter) ────────────────────────────────
  // batch_id = campanha_id por disparo da campanha. Expõe os lotes p/ a UI de
  // reverter descobrir o que pode ser desfeito. A agregação fina (estado por
  // lote) é runtime da fila/producer. WIRE-RUNTIME: por ora derivamos do pedido.
  batches: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      // batch_id de uma campanha = o próprio id (origem=campanha). Agregamos os
      // pedidos por estado p/ a UI saber se há o que reverter.
      const aggregate = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.job.groupBy({
            by: ["estado"],
            where: { accountId: ctx.accountId, batchId: input.id },
            _count: { _all: true },
          }),
        ctx.db,
      );
      const perState = Object.fromEntries(
        aggregate.map((a) => [a.state, a._count._all]),
      );
      return {
        items: [
          {
            batchId: input.id,
            perState,
            revertible: (perState["pendente"] ?? 0) > 0 || (perState["entregue"] ?? 0) > 0,
          },
        ],
      };
    }),

  // ── FORÇAR (Idempotency-Key obrigatório; só campanha) ───────────────────────
  // 03-api §1 Forçar: body { link|link_id, grupos_ids? }. Override por (produto×
  // grupo), idempotente por idempotency_key. `forcarLink` (acionar.ts) resolve o
  // link→produto (shopeeDaConta), carrega o snapshot, monta o `post` por grupo e
  // chama o domínio `forcar` (reserva forçada + auditoria + bloqueio-por-original-
  // em-voo). O relay deposita os pedidos forçados na fila.
  force: externalEffectProcedure
    .input(
      z.object({
        id: z.string().uuid(), // campanhaId
        link: z.string().min(1),
        groupIds: z.array(z.string().uuid()).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const r = await forceLink({
        accountId: ctx.accountId,
        campaignId: input.id,
        rawLink: input.link,
        groupIds: input.groupIds,
        idempotencyKey: ctx.idempotencyKey,
        who: "operador",
      });
      if (r.outcome !== "resolvido") {
        // link inválido (não é produto) ou resolução transitória indisponível.
        throw new TRPCError({
          code: r.outcome === "link_invalido" ? "BAD_REQUEST" : "TIMEOUT",
          message:
            r.outcome === "link_invalido"
              ? "link não resolve em produto (forçar só vale p/ produto da campanha)"
              : "resolução do produto indisponível agora — tente de novo",
        });
      }
      return {
        canonicalProductId: r.canonicalProductId,
        forced: r.forced,
        blocked: r.blocked,
        items: r.items,
      };
    }),

  // ── REVERTER (por batch_id; Idempotency-Key; idempotente por batch_id) ──────
  // batch_id = campanha_id. Domínio `reverter` junta cancel (não-despachado) +
  // revoke (enviado) + revogar-ao-confirmar (em voo). Os hooks vivos (fila.cancelar
  // + transportePorChip) vêm da orquestração via `runtimeControlesDaConta` — no
  // all-in-one (api+workers no mesmo processo) FUNCIONA de verdade.
  revert: externalEffectProcedure
    .input(z.object({ batchId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const deps = revertDeps(ctx);
      const r = await revertDomain(deps, ctx.accountId, input.batchId);
      return r;
    }),
});
