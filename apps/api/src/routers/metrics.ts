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
//   porCampanha  → porCampanha(contaId, { desde, ate, client }).
//   porGrupo     → porGrupo(contaId, campanhaId, { desde, ate, client }).
//   funil        → funil(contaId, campanhaId, { desde, ate, client }).
//   leitores     → leitores(contaId, { desde, ate, campanhaId?, client }).
//   captacao     → captacao(contaId, { desde, ate, client }).

import { z } from "zod";

import {
  overview,
  byCampaign,
  byGroup,
  funnel,
  readers,
  acquisition,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

/** Teto de janela: 90 dias (em ms). 03-api §Decisões: "janela ≤90 dias". */
const WINDOW_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Período {desde, ate}: aceita ISO string ou epoch (z.coerce.date). Valida
 * desde < ate e date-range <= 90d — caso contrário BAD_REQUEST (via Zod).
 */
const periodInput = z
  .object({
    since: z.coerce.date(),
    until: z.coerce.date(),
  })
  .refine((p) => p.since.getTime() < p.until.getTime(), {
    message: "`desde` deve ser anterior a `ate`.",
    path: ["ate"],
  })
  .refine((p) => p.until.getTime() - p.since.getTime() <= WINDOW_MAX_MS, {
    message: "Janela máxima de 90 dias.",
    path: ["ate"],
  });

/** Período + a campanha-alvo (por-grupo / funil exigem campanha_id). */
const periodWithCampaign = z
  .object({
    campaignId: z.string().uuid(),
    since: z.coerce.date(),
    until: z.coerce.date(),
  })
  .refine((p) => p.since.getTime() < p.until.getTime(), {
    message: "`desde` deve ser anterior a `ate`.",
    path: ["ate"],
  })
  .refine((p) => p.until.getTime() - p.since.getTime() <= WINDOW_MAX_MS, {
    message: "Janela máxima de 90 dias.",
    path: ["ate"],
  });

/** Período + campanha OPCIONAL (leitores filtra por campanha quando vier). */
const periodCampaignOptional = z
  .object({
    campaignId: z.string().uuid().optional(),
    since: z.coerce.date(),
    until: z.coerce.date(),
  })
  .refine((p) => p.since.getTime() < p.until.getTime(), {
    message: "`desde` deve ser anterior a `ate`.",
    path: ["ate"],
  })
  .refine((p) => p.until.getTime() - p.since.getTime() <= WINDOW_MAX_MS, {
    message: "Janela máxima de 90 dias.",
    path: ["ate"],
  });

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const metricsRouter = router({
  // ── VISÃO GERAL (KPIs de topo) ──────────────────────────────────────────────
  // cliques(firme) + comissao_estimada/confirmada(defasada) + entregas +
  // leitores_distintos(piso) + nao_atribuido. Janela explícita no payload.
  overview: publicProcedure.input(periodInput).query(async ({ ctx, input }) => {
    return overview(ctx.accountId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── POR CAMPANHA ────────────────────────────────────────────────────────────
  // [{ campanha_id, cliques, conversoes, comissao_estimada, comissao_confirmada,
  //   entregas }] + fonte_cliques(firme)/fonte_comissao(defasada) + nao_atribuido.
  byCampaign: publicProcedure.input(periodInput).query(async ({ ctx, input }) => {
    return byCampaign(ctx.accountId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── POR GRUPO (de uma campanha; detecção de grupo morto pelo clique) ─────────
  byGroup: publicProcedure.input(periodWithCampaign).query(async ({ ctx, input }) => {
    return byGroup(ctx.accountId, input.campaignId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── FUNIL (envio → clique → conversão; sem chaves → para no clique, flag) ────
  funnel: publicProcedure.input(periodWithCampaign).query(async ({ ctx, input }) => {
    return funnel(ctx.accountId, input.campaignId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── LEITORES (recibo de leitura = PISO; ranking por LID pseudônimo) ──────────
  // campanha_id OPCIONAL: quando vier, casa o recibo por messageId→envio.
  readers: publicProcedure
    .input(periodCampaignOptional)
    .query(async ({ ctx, input }) => {
      return readers(ctx.accountId, {
        since: input.since,
        until: input.until,
        ...(input.campaignId ? { campaignId: input.campaignId } : {}),
        client: ctx.db,
      });
    }),

  // ── CAPTAÇÃO (cliques de convite por link/origem + clique_sem_grupo_elegivel) ─
  acquisition: publicProcedure.input(periodInput).query(async ({ ctx, input }) => {
    return acquisition(ctx.accountId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),
});
