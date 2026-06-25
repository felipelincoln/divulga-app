// @divulga/domain — módulo MÉTRICAS: consultas (read-only / agregações).
//
// LÊ os sinais públicos e monta os números, cada um ROTULADO pela confiabilidade
// da fonte + janela explícita + `nao_atribuido`. NÃO escreve nada, NÃO decide
// nada do fluxo (metricas.md §Garantias "Só lê contratos públicos").
//
// Fontes e rótulos (metricas.md §O que é):
//   - clique_evento (tipo=produto)        → FIRME    (tempo real)
//   - comissao (estado≠cancelada)         → DEFASADA (validação ~D+1)
//   - recibo_leitura (LID distinto)       → PISO     (parcial, nunca taxa)
//   - pedido (estado=entregue) = entregas → base do funil, vem do PRODUCER
//   - convite_clique_evento               → captação (FIRME, distinto do produto)
//
// Atribuição (metricas.md §Atribuição):
//   - clique casa por (batch_id, grupo_id); órfão (sem envio) = "não atribuído".
//   - recibo casa por messageId→envio (aqui: messageId do despacho).

import type { PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";

import type {
  Funnel,
  Window,
  CampaignRow,
  CaptureRow,
  GroupRow,
  ReaderRow,
  CaptureReport,
  ReadersReport,
  ReportByCampaign,
  ReportByGroup,
  Overview,
} from "./tipos.js";

// ────────────────────────────────────────────────────────────────────────────
// helpers
// ────────────────────────────────────────────────────────────────────────────

interface Args {
  readonly since: Date;
  readonly until: Date;
  readonly client?: PrismaClient;
}

function window(since: Date, until: Date): Window {
  return { since, until };
}

/**
 * Cliques de produto atribuídos vs. órfãos. Um clique casa por `(batch_id,
 * grupo_id)`; é ATRIBUÍDO se existe ao menos 1 pedido (envio) com aquele
 * `(batch_id, grupo_id)`. Sem envio correspondente = ÓRFÃO → "não atribuído"
 * (metricas.md §Atribuição "Órfão ... contabilizado, nunca descartado calado").
 */
async function countClicks(
  accountId: string,
  args: Args,
  filter?: { batchId?: string; groupId?: string },
): Promise<{ attributed: number; unattributed: number; byKey: Map<string, number> }> {
  const client = args.client ?? prismaSingleton;
  return withAccount(
    accountId,
    async (tx) => {
      const clicks = await tx.clickEvent.findMany({
        where: {
          accountId,
          type: "produto",
          ts: { gte: args.since, lt: args.until },
          ...(filter?.batchId ? { batchId: filter.batchId } : {}),
          ...(filter?.groupId ? { groupId: filter.groupId } : {}),
        },
        select: { batchId: true, groupId: true },
      });

      // Conjunto de pares (batch,grupo) que TÊM envio — o pedido é o registro do
      // producer que carrega batch_id×grupo (a base "entregas" do funil também).
      const jobs = await tx.job.findMany({
        where: {
          accountId,
          ...(filter?.batchId ? { batchId: filter.batchId } : {}),
          ...(filter?.groupId ? { groupId: filter.groupId } : {}),
        },
        select: { batchId: true, groupId: true },
        distinct: ["batchId", "grupoId"],
      });
      const withSend = new Set(jobs.map((p) => `${p.batchId}::${p.groupId}`));

      let attributed = 0;
      let unattributed = 0;
      const byKey = new Map<string, number>();
      for (const c of clicks) {
        const key = `${c.batchId}::${c.groupId}`;
        if (withSend.has(key)) {
          attributed++;
          byKey.set(key, (byKey.get(key) ?? 0) + 1);
        } else {
          unattributed++;
        }
      }
      return { attributed, unattributed, byKey };
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 1) VISÃO GERAL
// ────────────────────────────────────────────────────────────────────────────

/**
 * KPIs de topo. Cada KPI rotulado pela sua fonte:
 *  - cliques            → FIRME
 *  - comissão estim/conf→ DEFASADA
 *  - leitores distintos → PISO
 * `nao_atribuido` = cliques órfãos (sem envio), contabilizado à parte.
 */
export async function overview(accountId: string, args: Args): Promise<Overview> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);

  const cli = await countClicks(accountId, args);

  return withAccount(
    accountId,
    async (tx) => {
      // Comissão DEFASADA: estimada = soma ao-vivo de não-canceladas; confirmada
      // = soma validada. cancelada NÃO soma (estorno).
      const comAgg = await tx.commission.aggregate({
        where: { accountId, state: { not: "cancelada" }, windowAt: { gte: args.since, lte: args.until } },
        _sum: { liveRevenue: true, validatedRevenue: true },
      });

      // Entregas = pedidos terminados em `entregue` (producer conhece batch×grupo).
      const deliveries = await tx.job.count({
        where: { accountId, state: "entregue", depositedAt: { gte: args.since, lt: args.until } },
      });

      // Leitores distintos PISO: pseudônimos distintos (cota inferior, nunca taxa).
      const lids = await tx.readReceipt.findMany({
        where: { accountId, createdAt: { gte: args.since, lt: args.until } },
        select: { userHash: true },
        distinct: ["userHash"],
      });

      return {
        window: j,
        clicks: { value: cli.attributed, source_reliability: "firme", window: j },
        estimated_commission: {
          value: Number(comAgg._sum.liveRevenue ?? 0),
          source_reliability: "defasada",
          window: j,
        },
        confirmed_commission: {
          value: Number(comAgg._sum.validatedRevenue ?? 0),
          source_reliability: "defasada",
          window: j,
        },
        deliveries: { value: deliveries, source_reliability: "firme", window: j },
        distinct_readers: { value: lids.length, source_reliability: "piso", window: j },
        unattributed: cli.unattributed,
      } satisfies Overview;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 2) POR CAMPANHA
// ────────────────────────────────────────────────────────────────────────────

export async function byCampaign(accountId: string, args: Args): Promise<ReportByCampaign> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);
  const cli = await countClicks(accountId, args);

  return withAccount(
    accountId,
    async (tx) => {
      // cliques por campanha (batch_id) — só os ATRIBUÍDOS (têm envio).
      const clicksByCampaign = new Map<string, number>();
      for (const [key, n] of cli.byKey) {
        const batch = key.split("::")[0]!;
        clicksByCampaign.set(batch, (clicksByCampaign.get(batch) ?? 0) + n);
      }

      // entregas por campanha (batch_id) = pedidos entregues.
      const entregasRows = await tx.job.groupBy({
        by: ["batchId"],
        where: { accountId, state: "entregue", depositedAt: { gte: args.since, lt: args.until } },
        _count: { _all: true },
      });
      const deliveriesByCampaign = new Map(entregasRows.map((r) => [r.batchId, r._count._all]));

      // comissão por campanha (estado≠cancelada).
      const commissions = await tx.commission.findMany({
        where: { accountId, state: { not: "cancelada" }, windowAt: { gte: args.since, lte: args.until } },
        select: { campaignId: true, liveRevenue: true, validatedRevenue: true },
      });
      const commByCampaign = new Map<
        string,
        { estimated: number; confirmed: number; conversions: number }
      >();
      for (const c of commissions) {
        const cur = commByCampaign.get(c.campaignId) ?? { estimated: 0, confirmed: 0, conversions: 0 };
        cur.estimated += Number(c.liveRevenue);
        cur.confirmed += Number(c.validatedRevenue ?? 0);
        cur.conversions += 1;
        commByCampaign.set(c.campaignId, cur);
      }

      const campaigns = new Set<string>([
        ...clicksByCampaign.keys(),
        ...deliveriesByCampaign.keys(),
        ...commByCampaign.keys(),
      ]);

      const rows: CampaignRow[] = [...campaigns].map((campaign_id) => {
        const com = commByCampaign.get(campaign_id);
        return {
          campaign_id,
          clicks: clicksByCampaign.get(campaign_id) ?? 0,
          conversions: com?.conversions ?? 0,
          estimated_commission: com?.estimated ?? 0,
          confirmed_commission: com?.confirmed ?? 0,
          deliveries: deliveriesByCampaign.get(campaign_id) ?? 0,
        };
      });
      rows.sort((a, b) => b.clicks - a.clicks);

      return {
        window: j,
        rows,
        clicks_source: "firme",
        commission_source: "defasada",
        unattributed: cli.unattributed,
      } satisfies ReportByCampaign;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 3) POR GRUPO (de uma campanha) — detecção de grupo morto pelo clique
// ────────────────────────────────────────────────────────────────────────────

export async function byGroup(
  accountId: string,
  campaignId: string,
  args: Args,
): Promise<ReportByGroup> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);
  const cli = await countClicks(accountId, args, { batchId: campaignId });

  return withAccount(
    accountId,
    async (tx) => {
      const clicksByGroup = new Map<string, number>();
      for (const [key, n] of cli.byKey) {
        const group = key.split("::")[1]!;
        clicksByGroup.set(group, (clicksByGroup.get(group) ?? 0) + n);
      }

      const entregasRows = await tx.job.groupBy({
        by: ["grupoId"],
        where: {
          accountId,
          batchId: campaignId,
          state: "entregue",
          depositedAt: { gte: args.since, lt: args.until },
        },
        _count: { _all: true },
      });
      const deliveriesByGroup = new Map(entregasRows.map((r) => [r.groupId, r._count._all]));

      const commissions = await tx.commission.findMany({
        where: {
          accountId,
          campaignId,
          state: { not: "cancelada" },
          windowAt: { gte: args.since, lte: args.until },
        },
        select: { groupId: true, liveRevenue: true, validatedRevenue: true },
      });
      const commByGroup = new Map<
        string,
        { estimated: number; confirmed: number; conversions: number }
      >();
      for (const c of commissions) {
        const cur = commByGroup.get(c.groupId) ?? { estimated: 0, confirmed: 0, conversions: 0 };
        cur.estimated += Number(c.liveRevenue);
        cur.confirmed += Number(c.validatedRevenue ?? 0);
        cur.conversions += 1;
        commByGroup.set(c.groupId, cur);
      }

      const groups = new Set<string>([
        ...clicksByGroup.keys(),
        ...deliveriesByGroup.keys(),
        ...commByGroup.keys(),
      ]);

      const rows: GroupRow[] = [...groups].map((group_id) => {
        const com = commByGroup.get(group_id);
        const clicks = clicksByGroup.get(group_id) ?? 0;
        const deliveries = deliveriesByGroup.get(group_id) ?? 0;
        return {
          group_id,
          clicks,
          conversions: com?.conversions ?? 0,
          estimated_commission: com?.estimated ?? 0,
          confirmed_commission: com?.confirmed ?? 0,
          deliveries,
          // GRUPO MORTO: entregou mas não houve clique (detecção pelo clique,
          // tempo real, antes de qualquer venda).
          dead_group: deliveries > 0 && clicks === 0,
        };
      });
      rows.sort((a, b) => b.clicks - a.clicks);

      return {
        window: j,
        campaign_id: campaignId,
        rows,
        clicks_source: "firme",
        commission_source: "defasada",
        unattributed: cli.unattributed,
      } satisfies ReportByGroup;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 4) FUNIL (envio → clique → conversão)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Funil de uma campanha: envio (entregas, producer) → clique (FIRME) → conversão
 * (DEFASADA). `sem_afiliado` = conta sem chaves Shopee ativas → funil PARA no
 * clique (o zero na comissão é ausência de afiliado, não venda perdida).
 */
export async function funnel(
  accountId: string,
  campaignId: string,
  args: Args,
): Promise<Funnel> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);
  const cli = await countClicks(accountId, args, { batchId: campaignId });

  return withAccount(
    accountId,
    async (tx) => {
      const send = await tx.job.count({
        where: {
          accountId,
          batchId: campaignId,
          state: "entregue",
          depositedAt: { gte: args.since, lt: args.until },
        },
      });

      const comAgg = await tx.commission.aggregate({
        where: {
          accountId,
          campaignId,
          state: { not: "cancelada" },
          windowAt: { gte: args.since, lte: args.until },
        },
        _sum: { liveRevenue: true, validatedRevenue: true },
        _count: { _all: true },
      });

      // Conta SEM chaves ativas → sem afiliado → funil para no clique. Chaves
      // "ativa" = único estado que gera afiliado/comissão.
      const activeKey = await tx.accountShopeeKey.count({
        where: { accountId, state: "ativa" },
      });

      return {
        window: j,
        campaign_id: campaignId,
        send,
        click: cli.attributed,
        conversion: comAgg._count._all,
        estimated_commission: Number(comAgg._sum.liveRevenue ?? 0),
        confirmed_commission: Number(comAgg._sum.validatedRevenue ?? 0),
        no_affiliate: activeKey === 0,
      } satisfies Funnel;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 5) LEITORES (recibo de leitura = PISO)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Leitores distintos + ranking de engajados por LID pseudônimo. PISO sempre:
 * "≥N leram", NUNCA taxa/%/censo. Quando `campanhaId` é dado, casa o recibo por
 * messageId→envio (despacho daquela campanha).
 */
export async function readers(
  accountId: string,
  args: Args & { campaignId?: string },
): Promise<ReadersReport> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);

  return withAccount(
    accountId,
    async (tx) => {
      // Filtro por campanha: recibo casa por messageId→envio (NUNCA LID→envio).
      // O despacho é o mapa id_pedido↔messageId↔batch_id; pega os messageIds da
      // campanha e filtra os recibos por eles.
      let messageIds: string[] | undefined;
      if (args.campaignId) {
        const dispatches = await tx.dispatch.findMany({
          where: { accountId, batchId: args.campaignId },
          select: { messageId: true },
        });
        messageIds = dispatches.map((d) => d.messageId);
        if (messageIds.length === 0) {
          return {
            window: j,
            campaign_id: args.campaignId,
            distinct_readers: { value: 0, source_reliability: "piso", window: j },
            ranking: [],
            low_coverage: 0,
          } satisfies ReadersReport;
        }
      }

      const receipts = await tx.readReceipt.findMany({
        where: {
          accountId,
          createdAt: { gte: args.since, lt: args.until },
          ...(messageIds ? { messageId: { in: messageIds } } : {}),
        },
        select: { userHash: true, coverage: true },
      });

      const byLid = new Map<string, number>();
      let lowCoverage = 0;
      for (const r of receipts) {
        byLid.set(r.userHash, (byLid.get(r.userHash) ?? 0) + 1);
        if (r.coverage === "baixa") lowCoverage++;
      }

      const ranking: ReaderRow[] = [...byLid.entries()]
        .map(([lid, engagement]) => ({ lid, engagement }))
        .sort((a, b) => b.engagement - a.engagement);

      return {
        window: j,
        campaign_id: args.campaignId,
        distinct_readers: { value: byLid.size, source_reliability: "piso", window: j },
        ranking,
        low_coverage: lowCoverage,
      } satisfies ReadersReport;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 6) CAPTAÇÃO (clique de convite = roteador, distinto do clique de produto)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Cliques de convite por link/origem (novos membros entrando), distintos do
 * clique de produto. Expõe "clique sem grupo elegível" como sinal de capacidade
 * esgotada. FIRME (do redirector de convite, tempo real).
 */
export async function acquisition(accountId: string, args: Args): Promise<CaptureReport> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);

  return withAccount(
    accountId,
    async (tx) => {
      const clicks = await tx.inviteClickEvent.findMany({
        where: { accountId, ts: { gte: args.since, lt: args.until } },
        select: {
          inviteLinkId: true,
          sourceLabel: true,
          routedToGroupId: true,
          noEligibleGroup: true,
        },
      });

      const byLink = new Map<
        string,
        { source_label: string | null; clicks: number; routed: number; sem: number }
      >();
      let noneTotal = 0;
      for (const c of clicks) {
        const cur =
          byLink.get(c.inviteLinkId) ??
          { source_label: c.sourceLabel, clicks: 0, routed: 0, sem: 0 };
        cur.clicks += 1;
        if (c.routedToGroupId) cur.routed += 1;
        if (c.noEligibleGroup) {
          cur.sem += 1;
          noneTotal += 1;
        }
        byLink.set(c.inviteLinkId, cur);
      }

      const rows: CaptureRow[] = [...byLink.entries()]
        .map(([invite_link_id, v]) => ({
          invite_link_id,
          source_label: v.source_label,
          clicks: v.clicks,
          routed: v.routed,
          no_eligible_group: v.sem,
        }))
        .sort((a, b) => b.clicks - a.clicks);

      return {
        window: j,
        rows,
        source_reliability: "firme",
        clicks_no_eligible_group_total: noneTotal,
      } satisfies CaptureReport;
    },
    client,
  );
}
