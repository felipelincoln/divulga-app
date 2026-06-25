// @divulga/api — METRICS router.
//
// 03-api-contratos §7. ALL read-only (query), with an explicit `janela` (window)
// and each number labeled by source (fonte_confiabilidade: firme|defasada|piso).
// This router does NOT aggregate anything on its own: it delegates to the
// ALREADY-BUILT queries in @divulga/domain (metricas), which already return
// window + fonte_confiabilidade + nao_atribuido. The router only:
//   - validates {since, until} (z.coerce.date) + campaignId when required;
//   - enforces the window ceiling (date-range <= 90 days);
//   - injects ctx.accountId (single-workspace — NEVER from the input) and ctx.db.
//
// Procedure → domain function mapping (03-api §7):
//   overview     → overview(accountId, { since, until, client }).
//   byCampaign   → byCampaign(accountId, { since, until, client }).
//   byGroup      → byGroup(accountId, campaignId, { since, until, client }).
//   funnel       → funnel(accountId, campaignId, { since, until, client }).
//   readers      → readers(accountId, { since, until, campaignId?, client }).
//   acquisition  → acquisition(accountId, { since, until, client }).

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

/** Window ceiling: 90 days (in ms). 03-api §Decisões: "janela ≤90 dias". */
const WINDOW_MAX_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Period {since, until}: accepts ISO string or epoch (z.coerce.date). Validates
 * since < until and date-range <= 90d — otherwise BAD_REQUEST (via Zod).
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

/** Period + the target campaign (by-group / funnel require campaign_id). */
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

/** Period + OPTIONAL campaign (readers filters by campaign when provided). */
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
  // ── OVERVIEW (top-line KPIs) ────────────────────────────────────────────────
  // cliques(firme) + comissao_estimada/confirmada(defasada) + entregas +
  // leitores_distintos(piso) + nao_atribuido. Explicit window in the payload.
  overview: publicProcedure.input(periodInput).query(async ({ ctx, input }) => {
    return overview(ctx.accountId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── BY CAMPAIGN ─────────────────────────────────────────────────────────────
  // [{ campanha_id, cliques, conversoes, comissao_estimada, comissao_confirmada,
  //   entregas }] + fonte_cliques(firme)/fonte_comissao(defasada) + nao_atribuido.
  byCampaign: publicProcedure.input(periodInput).query(async ({ ctx, input }) => {
    return byCampaign(ctx.accountId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── BY GROUP (of a campaign; dead-group detection via the click) ─────────────
  byGroup: publicProcedure.input(periodWithCampaign).query(async ({ ctx, input }) => {
    return byGroup(ctx.accountId, input.campaignId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── FUNNEL (send → click → conversion; no keys → stops at the click, flag) ───
  funnel: publicProcedure.input(periodWithCampaign).query(async ({ ctx, input }) => {
    return funnel(ctx.accountId, input.campaignId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),

  // ── READERS (read receipt = FLOOR; ranking by pseudonymous LID) ─────────────
  // campaign_id OPTIONAL: when provided, matches the receipt by messageId→send.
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

  // ── ACQUISITION (invite clicks by link/source + clique_sem_grupo_elegivel) ───
  acquisition: publicProcedure.input(periodInput).query(async ({ ctx, input }) => {
    return acquisition(ctx.accountId, {
      since: input.since,
      until: input.until,
      client: ctx.db,
    });
  }),
});
