// @divulga/domain — METRICS module: commission reconciliation.
//
// Ingests the Shopee report (a list of conversions keyed by `conversionId`) and
// performs an idempotent UPSERT by `conversionId` into the `commission` table.
// Reconciliation is the bridge between @divulga/shopee (which produces
// `[{conversionId, utmContent, receitaAoVivo, receitaValidada}]`) and the LAGGING
// metric.
//
// Source of behavior:
//   /Users/felipe/Repos/divulga/integracao-shopee.md §Comissão
//   /Users/felipe/Repos/divulga/metricas.md §Atribuição
//   planejamento/01-data-model.md §12 (comissao, comissao_fora_plataforma)
//
// Invariants (from the doc):
//  - IDEMPOTENT by `conversionId`: the live value is REPLACED (not summed) when it
//    validates (estimated→confirmed). No double-counting, no number that "drifts"
//    without warning (metricas.md §Atribuição).
//  - Attribution by `(campanhaId, grupoId)` via positional parse of utmContent
//    (subId1=campaign, subId2=group). IMMUTABLE after the first attribution: a
//    subId change reported between pulls is IGNORED (anomaly logged), it does not
//    re-attribute (integracao-shopee §Comissão "par imutável após 1ª atribuição").
//  - DISAPPEARANCE/REVERSAL: a conversionId that vanished from the re-pulled window
//    is marked `cancelada` (does not sum) — never phantom revenue.
//  - UNATTRIBUTED: a conversion whose utmContent does not parse / whose subId2 has
//    no known group goes to the "off-platform / unattributed" bucket, never
//    silently discarded (integracao-shopee §Comissão "balde fora").

import type { Prisma, PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";
import { readSubidMap } from "@divulga/shopee";

// ────────────────────────────────────────────────────────────────────────────
// Input: the shape of a conversion in the Shopee report
// ────────────────────────────────────────────────────────────────────────────

/**
 * A conversion from the Shopee report (conversionReport / validatedReport).
 * `utmContent` carries the subIds concatenated by hyphen (subId1-subId2-…); the
 * positional parse recovers `(campaign, group)`.
 *
 * `validatedRevenue` present ⇒ Shopee VALIDATED it (becomes `confirmed`); absent ⇒
 * still a live projection.
 */
export interface ShopeeConversion {
  readonly conversionId: string;
  /** subIds concatenated by hyphen — `v1-v2-…`. // VALIDAR-E2E the exact format. */
  readonly utmContent: string;
  readonly liveRevenue: number;
  readonly validatedRevenue?: number | null;
}

/** Full report of one pull, with the window that produced it. */
export interface CommissionReport {
  readonly since: Date;
  readonly until: Date;
  readonly conversions: readonly ShopeeConversion[];
}

export interface ReconciliationResult {
  /** conversions created/updated and attributed to a known group. */
  readonly attributed: number;
  /** conversions whose utmContent did not parse / subId2 without group → "off" bucket. */
  readonly unattributed: number;
  /** conversions that VANISHED from the re-pulled window → marked `cancelada`. */
  readonly cancelled: number;
  /** anomalies: reported subId changed between pulls (attribution is IMMUTABLE). */
  readonly attribution_anomalies: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Positional parse of utmContent → (campaign, group)
// ────────────────────────────────────────────────────────────────────────────

export interface SubIdsParsed {
  /** subId1 = campaign. */
  readonly campaign: string;
  /** subId2 = group. */
  readonly group: string;
}

/**
 * POSITIONAL parse of utmContent: `subId1-subId2-…` → `{campaign, group}`.
 * Positional `split('-')` — subId1 at index 0, subId2 at index 1. Each value is
 * alphanumeric with no hyphen (the hyphen is the separator), so the split is safe.
 * Returns `null` if there are fewer than 2 non-empty positions (goes to the "off"
 * bucket).
 *
 * // VALIDAR-E2E: confirm the separator/positional parse against the real report
 * // (integracao-shopee §Gaps abertos "Formato do utmContent com 2 subIds").
 */
export function parseUtmContent(utmContent: string): SubIdsParsed | null {
  if (typeof utmContent !== "string") return null;
  const parts = utmContent.split("-");
  const campaign = parts[0]?.trim();
  const group = parts[1]?.trim();
  if (!campaign || !group) return null;
  return { campaign, group };
}

// ────────────────────────────────────────────────────────────────────────────
// Reconciliation — idempotent upsert by conversionId
// ────────────────────────────────────────────────────────────────────────────

/**
 * Reconciles a Shopee report into the `commission` table (idempotent by
 * conversionId). For each conversion:
 *
 *  1. positional parse of utmContent → `(subId1=campaign, subId2=group)`;
 *  2. resolve `subId2 → grupo_id` via `subid_mapa` (@divulga/shopee). The map is
 *     append-only: late reports (up to 90d) always resolve to the original group;
 *  3. UPSERT by conversionId:
 *     - NEW → insert with the attribution `(campanha_id, grupo_id)` (immutable);
 *     - EXISTING → update ONLY the values (live revenue REPLACED, not summed;
 *       validated revenue when present) and the state (live→validated). The
 *       attribution `(campanha_id, grupo_id)` NEVER changes; a reported subId that
 *       differs from the stored one is an ANOMALY (counted, not re-attributed).
 *
 * Conversions whose utmContent does not parse OR whose subId2 is not in `subid_mapa`
 * go to the "unattributed" bucket (counted in the result, never discarded).
 *
 * DISAPPEARANCE: conversionIds that existed in the window `[since, until)` but did
 * NOT come in this pull are marked `cancelada` (Shopee reversal). `cancelada` does
 * not sum into any aggregation.
 *
 * `campaignIdResolver` maps subId1 (namespaced, e.g. `wf`+hex) → the internal
 * `campanha_id` (uuid). Default: identity (subId1 is already the campanha_id).
 * The `group` (subId2) ALWAYS resolves via `subid_mapa` (append-only map per account).
 */
export async function reconcileCommission(
  accountId: string,
  rel: CommissionReport,
  opts: {
    /** subId1 → internal campanha_id. Default: identity. */
    readonly campaignIdResolver?: (subId1: string) => string;
    /** Anomaly-logging hook (subId changed between pulls). */
    readonly onAnomaly?: (info: {
      conversionId: string;
      saved: { campaignId: string; groupId: string };
      reported: { campaign: string; group: string };
    }) => void;
    readonly client?: PrismaClient;
  } = {},
): Promise<ReconciliationResult> {
  const client = opts.client ?? prismaSingleton;
  const resolveCampaign = opts.campaignIdResolver ?? ((s: string) => s);

  let attributed = 0;
  let unattributed = 0;
  let anomalies = 0;

  const seenInPull = new Set<string>();

  for (const c of rel.conversions) {
    seenInPull.add(c.conversionId);

    const parsed = parseUtmContent(c.utmContent);
    if (!parsed) {
      // utmContent did not parse → "off-platform / unattributed".
      unattributed++;
      continue;
    }

    // subId2 (group) resolves via the append-only subid_mapa (late reports up to
    // 90d resolve to the original group).
    const groupId = await readSubidMap(accountId, parsed.group, client);
    if (!groupId) {
      // unknown subId2 (blasted outside the app) → "unattributed" bucket.
      unattributed++;
      continue;
    }
    const campaignId = resolveCampaign(parsed.campaign);

    await withAccount(
      accountId,
      async (tx) => {
        const existing = await tx.commission.findUnique({
          where: { conversionId: c.conversionId },
          select: { campaignId: true, groupId: true },
        });

        if (existing) {
          // Attribution IMMUTABLE: a reported subId differing from the stored one
          // is an anomaly (log it, do NOT re-attribute the group).
          if (existing.campaignId !== campaignId || existing.groupId !== groupId) {
            anomalies++;
            opts.onAnomaly?.({
              conversionId: c.conversionId,
              saved: existing,
              reported: { campaign: campaignId, group: groupId },
            });
          }
          // REPLACES values (does not sum); state advances live→validated when the
          // validated revenue appears. Re-pulling the SAME conversion = a value
          // no-op (idempotent).
          await tx.commission.update({
            where: { conversionId: c.conversionId },
            data: {
              liveRevenue: c.liveRevenue,
              validatedRevenue: c.validatedRevenue ?? null,
              state: c.validatedRevenue != null ? "validated" : "live",
              windowAt: rel.until,
              // campanhaId / grupoId do NOT go here — attribution is immutable.
            },
          });
        } else {
          await tx.commission.create({
            data: {
              conversionId: c.conversionId,
              accountId,
              campaignId,
              groupId,
              liveRevenue: c.liveRevenue,
              validatedRevenue: c.validatedRevenue ?? null,
              state: c.validatedRevenue != null ? "validated" : "live",
              windowAt: rel.until,
            },
          });
        }
      },
      client,
    );
    attributed++;
  }

  // DISAPPEARANCE/REVERSAL: conversions that existed in the window but vanished
  // from this pull → `cancelada` (does not sum). Only touches NON-cancelled rows
  // (idempotent: re-running neither re-cancels nor resurrects).
  const cancelled = await withAccount(
    accountId,
    async (tx) => {
      const inWindow = await tx.commission.findMany({
        where: {
          accountId,
          windowAt: { gte: rel.since, lte: rel.until },
          state: { not: "cancelled" },
        },
        select: { conversionId: true },
      });
      const disappeared = inWindow
        .map((x) => x.conversionId)
        .filter((id) => !seenInPull.has(id));
      if (disappeared.length === 0) return 0;
      const r = await tx.commission.updateMany({
        where: { conversionId: { in: disappeared } },
        data: { state: "cancelled" },
      });
      return r.count;
    },
    client,
  );

  return {
    attributed,
    unattributed,
    cancelled,
    attribution_anomalies: anomalies,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Off-platform commission (manual bucket / reconciliation against the total)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Records/updates the "off-platform" bucket of a window: the account's
 * `validatedReport` total vs. what was attributed to our campaigns. Makes
 * explicit "X of Y came from our campaigns, the rest is your blasting outside the
 * app" — avoids the perception of "hidden commission" (integracao-shopee §Comissão
 * "Conversões fora da plataforma").
 *
 * `attributedOurs` is computed from the attributed (validated) commissions in the
 * window; `restOutside = totalValidatedReport − attributedOurs` (floor 0).
 * Idempotent by `(account, window)`: re-recording the same window REPLACES (does
 * not sum).
 */
export async function registerOffPlatformCommission(
  accountId: string,
  window: { since: Date; until: Date },
  totalValidatedReport: number,
  client: PrismaClient = prismaSingleton,
): Promise<{ attributed_ours: number; rest_outside: number }> {
  return withAccount(
    accountId,
    async (tx) => {
      const agg = await tx.commission.aggregate({
        where: {
          accountId,
          state: "validated",
          windowAt: { gte: window.since, lte: window.until },
        },
        _sum: { validatedRevenue: true },
      });
      const attributed = Number(agg._sum.validatedRevenue ?? 0);
      const restOutside = Math.max(0, totalValidatedReport - attributed);

      // Idempotent by (account, window): find the window's row and replace it.
      const existing = await tx.offPlatformCommission.findFirst({
        where: { accountId, windowStart: window.since, windowEnd: window.until },
        select: { id: true },
      });
      if (existing) {
        await tx.offPlatformCommission.update({
          where: { id: existing.id },
          data: {
            totalValidatedReport,
            attributedOurs: attributed,
            restOutside,
          },
        });
      } else {
        await tx.offPlatformCommission.create({
          data: {
            accountId,
            windowStart: window.since,
            windowEnd: window.until,
            totalValidatedReport,
            attributedOurs: attributed,
            restOutside,
          },
        });
      }
      return { attributed_ours: attributed, rest_outside: restOutside };
    },
    client,
  );
}

/** Re-export of the Prisma type for callers that pass `client`. */
export type { Prisma };
