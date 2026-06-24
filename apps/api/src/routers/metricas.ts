// @divulga/api — router MÉTRICAS.
//
// 03-api-contratos §7. TODAS read-only (query), com `janela` explícita e cada
// número rotulado pela fonte (fonte_confiabilidade: firme|defasada|piso). Este
// router NÃO agrega nada por conta própria: delega às consultas JÁ PRONTAS de
// @divulga/domain (metricas), que já devolvem janela + fonte_confiabilidade +
// nao_atribuido. O router só:
//   - valida {desde, ate} (z.coerce.date) + campanhaId quando exigido;
//   - impõe o teto de janela (date-range <= 90 dias);
//   - injeta ctx.contaId (single-workspace — NUNCA vem do input) e ctx.db.
//
// Mapeamento procedure → função de domínio (03-api §7):
//   visaoGeral   → visaoGeral(contaId, { desde, ate, client }).
//   serie        → serie(contaId, { desde, ate, client }).
//   porCampanha  → porCampanha(contaId, { desde, ate, client }).
//   porGrupo     → porGrupo(contaId, campanhaId, { desde, ate, client }).
//   funil        → funil(contaId, campanhaId, { desde, ate, client }).
//   leitores     → leitores(contaId, { desde, ate, campanhaId?, client }).
//   captacao     → captacao(contaId, { desde, ate, client }).

import { z } from "zod";

import {
  visaoGeral,
  serie,
  porCampanha,
  porGrupo,
  funil,
  leitores,
  captacao,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

/** Teto de janela: 90 dias (em ms). 03-api §Decisões: "janela ≤90 dias". */
const JANELA_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Período {desde, ate}: aceita ISO string ou epoch (z.coerce.date). Valida
 * desde < ate e date-range <= 90d — caso contrário BAD_REQUEST (via Zod).
 */
const periodoInput = z
  .object({
    desde: z.coerce.date(),
    ate: z.coerce.date(),
  })
  .refine((p) => p.desde.getTime() < p.ate.getTime(), {
    message: "`desde` deve ser anterior a `ate`.",
    path: ["ate"],
  })
  .refine((p) => p.ate.getTime() - p.desde.getTime() <= JANELA_MAX_MS, {
    message: "Janela máxima de 90 dias.",
    path: ["ate"],
  });

/** Período + a campanha-alvo (por-grupo / funil exigem campanha_id). */
const periodoComCampanha = z
  .object({
    campanhaId: z.string().uuid(),
    desde: z.coerce.date(),
    ate: z.coerce.date(),
  })
  .refine((p) => p.desde.getTime() < p.ate.getTime(), {
    message: "`desde` deve ser anterior a `ate`.",
    path: ["ate"],
  })
  .refine((p) => p.ate.getTime() - p.desde.getTime() <= JANELA_MAX_MS, {
    message: "Janela máxima de 90 dias.",
    path: ["ate"],
  });

/** Período + campanha OPCIONAL (leitores filtra por campanha quando vier). */
const periodoCampanhaOpcional = z
  .object({
    campanhaId: z.string().uuid().optional(),
    desde: z.coerce.date(),
    ate: z.coerce.date(),
  })
  .refine((p) => p.desde.getTime() < p.ate.getTime(), {
    message: "`desde` deve ser anterior a `ate`.",
    path: ["ate"],
  })
  .refine((p) => p.ate.getTime() - p.desde.getTime() <= JANELA_MAX_MS, {
    message: "Janela máxima de 90 dias.",
    path: ["ate"],
  });

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const metricasRouter = router({
  // ── VISÃO GERAL (KPIs de topo) ──────────────────────────────────────────────
  // cliques(firme) + comissao_estimada/confirmada(defasada) + entregas +
  // leitores_distintos(piso) + nao_atribuido. Janela explícita no payload.
  visaoGeral: publicProcedure.input(periodoInput).query(async ({ ctx, input }) => {
    return visaoGeral(ctx.contaId, {
      desde: input.desde,
      ate: input.ate,
      client: ctx.db,
    });
  }),

  // ── SÉRIE (tendência por dia) ───────────────────────────────────────────────
  // Uma linha por DIA no intervalo, sem buracos: cliques(firme) do redirector +
  // pedidos/vendas/comissao_estimada/comissao_validada = 0 por ora (sem pull
  // Shopee). Alimenta os gráficos de linha.
  serie: publicProcedure.input(periodoInput).query(async ({ ctx, input }) => {
    return serie(ctx.contaId, {
      desde: input.desde,
      ate: input.ate,
      client: ctx.db,
    });
  }),

  // ── POR CAMPANHA ────────────────────────────────────────────────────────────
  // [{ campanha_id, cliques, conversoes, comissao_estimada, comissao_confirmada,
  //   entregas }] + fonte_cliques(firme)/fonte_comissao(defasada) + nao_atribuido.
  porCampanha: publicProcedure.input(periodoInput).query(async ({ ctx, input }) => {
    return porCampanha(ctx.contaId, {
      desde: input.desde,
      ate: input.ate,
      client: ctx.db,
    });
  }),

  // ── POR GRUPO (de uma campanha; detecção de grupo morto pelo clique) ─────────
  porGrupo: publicProcedure.input(periodoComCampanha).query(async ({ ctx, input }) => {
    return porGrupo(ctx.contaId, input.campanhaId, {
      desde: input.desde,
      ate: input.ate,
      client: ctx.db,
    });
  }),

  // ── FUNIL (envio → clique → conversão; sem chaves → para no clique, flag) ────
  funil: publicProcedure.input(periodoComCampanha).query(async ({ ctx, input }) => {
    return funil(ctx.contaId, input.campanhaId, {
      desde: input.desde,
      ate: input.ate,
      client: ctx.db,
    });
  }),

  // ── LEITORES (recibo de leitura = PISO; ranking por LID pseudônimo) ──────────
  // campanha_id OPCIONAL: quando vier, casa o recibo por messageId→envio.
  leitores: publicProcedure
    .input(periodoCampanhaOpcional)
    .query(async ({ ctx, input }) => {
      return leitores(ctx.contaId, {
        desde: input.desde,
        ate: input.ate,
        ...(input.campanhaId ? { campanhaId: input.campanhaId } : {}),
        client: ctx.db,
      });
    }),

  // ── CAPTAÇÃO (cliques de convite por link/origem + clique_sem_grupo_elegivel) ─
  captacao: publicProcedure.input(periodoInput).query(async ({ ctx, input }) => {
    return captacao(ctx.contaId, {
      desde: input.desde,
      ate: input.ate,
      client: ctx.db,
    });
  }),
});
