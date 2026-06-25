// @divulga/domain — METRICS module: queries (read-only / aggregations).
//
// READS the public signals and assembles the numbers, each one LABELED by source
// reliability + an explicit window + `nao_atribuido`. Writes NOTHING, decides
// NOTHING in the flow (metricas.md §Garantias "Só lê contratos públicos").
//
// Sources and labels (metricas.md §O que é):
//   - clique_evento (tipo=produto)        → FIRM    (real time)
//   - comissao (estado≠cancelada)         → LAGGED  (validation ~D+1)
//   - recibo_leitura (distinct LID)       → FLOOR   (partial, never a rate)
//   - pedido (estado=entregue) = deliveries → funnel base, comes from the PRODUCER
//   - convite_clique_evento               → acquisition (FIRM, distinct from product)
//
// Attribution (metricas.md §Atribuição):
//   - a click matches by (batch_id, grupo_id); orphan (no send) = "unattributed".
//   - a receipt matches by messageId→send (here: the dispatch's messageId).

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
} from "./types.js";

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
 * Attributed vs. orphan product clicks. A click matches by `(batch_id,
 * grupo_id)`; it's ATTRIBUTED if there is at least 1 job (send) with that
 * `(batch_id, grupo_id)`. No matching send = ORPHAN → "unattributed"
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
          type: "product",
          ts: { gte: args.since, lt: args.until },
          ...(filter?.batchId ? { batchId: filter.batchId } : {}),
          ...(filter?.groupId ? { groupId: filter.groupId } : {}),
        },
        select: { batchId: true, groupId: true },
      });

      // Set of (batch,group) pairs that HAVE a send — the job is the producer's
      // record carrying batch_id×group (also the funnel's "deliveries" base).
      const jobs = await tx.job.findMany({
        where: {
          accountId,
          ...(filter?.batchId ? { batchId: filter.batchId } : {}),
          ...(filter?.groupId ? { groupId: filter.groupId } : {}),
        },
        select: { batchId: true, groupId: true },
        distinct: ["batchId", "groupId"],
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
// 1) OVERVIEW
// ────────────────────────────────────────────────────────────────────────────

/**
 * Top-level KPIs. Each KPI labeled by its source:
 *  - clicks             → FIRM
 *  - commission est/conf→ LAGGED
 *  - distinct readers   → FLOOR
 * `nao_atribuido` = orphan clicks (no send), counted separately.
 */
export async function overview(accountId: string, args: Args): Promise<Overview> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);

  const cli = await countClicks(accountId, args);

  return withAccount(
    accountId,
    async (tx) => {
      // LAGGED commission: estimated = live sum of non-cancelled; confirmed
      // = validated sum. cancelled does NOT add (refund).
      const comAgg = await tx.commission.aggregate({
        where: { accountId, state: { not: "cancelled" }, windowAt: { gte: args.since, lte: args.until } },
        _sum: { liveRevenue: true, validatedRevenue: true },
      });

      // Deliveries = jobs ended in `delivered` (producer knows batch×group).
      const deliveries = await tx.job.count({
        where: { accountId, state: "delivered", depositedAt: { gte: args.since, lt: args.until } },
      });

      // FLOOR distinct readers: distinct pseudonyms (lower bound, never a rate).
      const lids = await tx.readReceipt.findMany({
        where: { accountId, createdAt: { gte: args.since, lt: args.until } },
        select: { userHash: true },
        distinct: ["userHash"],
      });

      return {
        window: j,
        clicks: { value: cli.attributed, source_reliability: "firm", window: j },
        estimated_commission: {
          value: Number(comAgg._sum.liveRevenue ?? 0),
          source_reliability: "lagged",
          window: j,
        },
        confirmed_commission: {
          value: Number(comAgg._sum.validatedRevenue ?? 0),
          source_reliability: "lagged",
          window: j,
        },
        deliveries: { value: deliveries, source_reliability: "firm", window: j },
        distinct_readers: { value: lids.length, source_reliability: "floor", window: j },
        unattributed: cli.unattributed,
      } satisfies Overview;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 2) BY CAMPAIGN
// ────────────────────────────────────────────────────────────────────────────

export async function byCampaign(accountId: string, args: Args): Promise<ReportByCampaign> {
  const client = args.client ?? prismaSingleton;
  const j = window(args.since, args.until);
  const cli = await countClicks(accountId, args);

  return withAccount(
    accountId,
    async (tx) => {
      // clicks per campaign (batch_id) — only the ATTRIBUTED ones (have a send).
      const clicksByCampaign = new Map<string, number>();
      for (const [key, n] of cli.byKey) {
        const batch = key.split("::")[0]!;
        clicksByCampaign.set(batch, (clicksByCampaign.get(batch) ?? 0) + n);
      }

      // deliveries per campaign (batch_id) = delivered jobs.
      const deliveryRows = await tx.job.groupBy({
        by: ["batchId"],
        where: { accountId, state: "delivered", depositedAt: { gte: args.since, lt: args.until } },
        _count: { _all: true },
      });
      const deliveriesByCampaign = new Map(deliveryRows.map((r) => [r.batchId, r._count._all]));

      // commission per campaign (state≠cancelled).
      const commissions = await tx.commission.findMany({
        where: { accountId, state: { not: "cancelled" }, windowAt: { gte: args.since, lte: args.until } },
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
        clicks_source: "firm",
        commission_source: "lagged",
        unattributed: cli.unattributed,
      } satisfies ReportByCampaign;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 3) BY GROUP (of a campaign) — dead-group detection via the click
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

      const deliveryRows = await tx.job.groupBy({
        by: ["groupId"],
        where: {
          accountId,
          batchId: campaignId,
          state: "delivered",
          depositedAt: { gte: args.since, lt: args.until },
        },
        _count: { _all: true },
      });
      const deliveriesByGroup = new Map(deliveryRows.map((r) => [r.groupId, r._count._all]));

      const commissions = await tx.commission.findMany({
        where: {
          accountId,
          campaignId,
          state: { not: "cancelled" },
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
          // DEAD GROUP: delivered but no click (detection via the click,
          // real time, before any sale).
          dead_group: deliveries > 0 && clicks === 0,
        };
      });
      rows.sort((a, b) => b.clicks - a.clicks);

      return {
        window: j,
        campaign_id: campaignId,
        rows,
        clicks_source: "firm",
        commission_source: "lagged",
        unattributed: cli.unattributed,
      } satisfies ReportByGroup;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 4) FUNNEL (send → click → conversion)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Funnel of a campaign: send (deliveries, producer) → click (FIRM) → conversion
 * (LAGGED). `no_affiliate` = account with no active Shopee keys → funnel STOPS at
 * the click (the zero commission is absence of an affiliate, not a lost sale).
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
          state: "delivered",
          depositedAt: { gte: args.since, lt: args.until },
        },
      });

      const comAgg = await tx.commission.aggregate({
        where: {
          accountId,
          campaignId,
          state: { not: "cancelled" },
          windowAt: { gte: args.since, lte: args.until },
        },
        _sum: { liveRevenue: true, validatedRevenue: true },
        _count: { _all: true },
      });

      // Account with NO active keys → no affiliate → funnel stops at the click.
      // "active" key = the only state that yields an affiliate/commission.
      const activeKey = await tx.accountShopeeKey.count({
        where: { accountId, state: "active" },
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
// 5) READERS (read receipt = FLOOR)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Distinct readers + ranking of engaged by pseudonymous LID. FLOOR always:
 * "≥N read", NEVER a rate/%/census. When `campaignId` is given, the receipt
 * matches by messageId→send (dispatch of that campaign).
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
      // Filter by campaign: receipt matches by messageId→send (NEVER LID→send).
      // The dispatch is the job_id↔messageId↔batch_id map; take the campaign's
      // messageIds and filter the receipts by them.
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
            distinct_readers: { value: 0, source_reliability: "floor", window: j },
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
        if (r.coverage === "low") lowCoverage++;
      }

      const ranking: ReaderRow[] = [...byLid.entries()]
        .map(([lid, engagement]) => ({ lid, engagement }))
        .sort((a, b) => b.engagement - a.engagement);

      return {
        window: j,
        campaign_id: args.campaignId,
        distinct_readers: { value: byLid.size, source_reliability: "floor", window: j },
        ranking,
        low_coverage: lowCoverage,
      } satisfies ReadersReport;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// 6) ACQUISITION (invite click = router, distinct from the product click)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Invite clicks per link/source (new members coming in), distinct from the
 * product click. Exposes "click with no eligible group" as a signal of exhausted
 * capacity. FIRM (from the invite redirector, real time).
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
        source_reliability: "firm",
        clicks_no_eligible_group_total: noneTotal,
      } satisfies CaptureReport;
    },
    client,
  );
}
