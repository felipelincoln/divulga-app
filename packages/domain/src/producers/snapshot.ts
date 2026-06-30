// PRODUCERS — loaders of the CampaignSnapshot from the database.
//
// Fine READ wiring: builds the `CampaignSnapshot` (template/coupon/variables/
// eligible groups/preview/cooldown) that the pipeline consumes. Lives here (domain)
// and not in the api because TWO edges need it:
//   - the api (manual paste)         → by `campaignId`;
//   - the worker (onInbound ingest)  → by `entryGroupJid`.
// Both reuse the SAME builder (`buildSnapshot`) — no divergence.

import { withAccount } from "@divulga/db";
import type { PrismaClient, Prisma } from "@divulga/db";
import { isGroupEligible } from "@divulga/contracts";
import type { CouponConfig, VariableConfig } from "@divulga/contracts";
import type { AccountId, GroupId } from "@divulga/queue";

import { rowToConfig as couponRowToConfig } from "../coupons/shape.js";
import { rowToConfig as variableRowToConfig } from "../variables/shape.js";
import type { CampaignSnapshot } from "./types.js";

/** Campaign row already with the includes the builder needs. */
type CampaignWithInclude = Prisma.CampaignGetPayload<{
  include: {
    couponV2s: { include: { couponV2: true } };
    groups: { include: { group: true } };
  };
}>;

const SNAPSHOT_INCLUDE = {
  couponV2s: { include: { couponV2: true } },
  groups: { include: { group: true } },
} satisfies Prisma.CampaignInclude;

/**
 * Builds the `CampaignSnapshot` from the campaign row (with includes) and the
 * account. Pure READ — no effects. Shared by both loaders.
 */
async function buildSnapshot(
  tx: Prisma.TransactionClient,
  accountId: string,
  c: CampaignWithInclude,
): Promise<CampaignSnapshot> {
  const account = await tx.account.findUnique({ where: { id: accountId } });
  const cooldownDurationMs = account?.cooldownDurationMs ?? 43_200_000;
  const timezone = account?.timezone ?? "America/Sao_Paulo";

  // eligible target groups — the canonical dispatch-target rule (active state,
  // active membership, enabled). See @divulga/contracts groups.ts.
  const groups: GroupId[] = c.groups
    .filter((cg) => isGroupEligible(cg.group))
    .map((cg) => cg.groupId as GroupId);

  // account-wide active variables (variable_v2; $name → values). Every active
  // variable applies to every campaign (same as the legacy behavior).
  const vars = await tx.variableV2.findMany({
    where: { accountId, archivedAt: null },
  });
  const variables: VariableConfig[] = vars.map(variableRowToConfig);

  // the campaign's eligible coupons (couponV2 join), dropping archived ones. The
  // BEST applicable coupon is picked PER PRODUCT at assembly (pickBestCoupon).
  const coupons: CouponConfig[] = c.couponV2s
    .map((cc) => cc.couponV2)
    .filter((cv) => cv.archivedAt === null)
    .map(couponRowToConfig);

  // `window` is OPTIONAL on the campaign now (null = 24/7). The runtime GATE reads the
  // campaign column directly (queue.ts), NOT this snapshot copy, so a 24/7 campaign's
  // null window here is inert — the cast keeps the policy shape unchanged.
  const window = c.window as { start: string; end: string };

  return {
    campaignId: c.id,
    accountId: accountId as AccountId,
    groups,
    templateBody: c.templateBody,
    variables,
    coupons,
    preview: {
      title: c.previewTitle,
      description: c.previewDescription,
      image: c.previewImage,
      backgroundColor: c.previewBackgroundColor,
    },
    previewMode: c.previewMode,
    policy: {
      window,
      week_days: c.daysOfWeek,
      interval_sec: Math.round(c.intervalMs / 1000),
      interval_ms: c.intervalMs,
    },
    timezone,
    convertAffiliate: c.convertAffiliate,
    cooldownDurationMs,
  } satisfies CampaignSnapshot;
}

/**
 * Loads the campaign snapshot from the database by `campaignId` (the api paste route).
 */
export async function loadCampaignSnapshot(
  db: PrismaClient,
  accountId: string,
  campaignId: string,
): Promise<CampaignSnapshot | null> {
  return withAccount(
    accountId,
    async (tx) => {
      const c = await tx.campaign.findUnique({
        where: { id: campaignId },
        include: SNAPSHOT_INCLUDE,
      });
      if (!c) return null;
      return buildSnapshot(tx, accountId, c);
    },
    db,
  );
}

/**
 * Resolves the ACTIVE campaign that listens to an entry group and returns its
 * snapshot (the worker's `onInbound` ingest route). Matches the campaign's own
 * `entryGroupJid === entryGroupJid`. Tie (>1 active) → most recent
 * (deterministic). None → null (`onInbound` returns `ignored_no_campaign`).
 *
 * DEPRECATED for ingestion fan-out: `entryGroupJid` is NOT unique — N campaigns
 * may share one entry group. Ingestion now uses `loadCampaignsByEntryGroup`
 * (returns ALL) and fans the inbound link into each. Kept for any single-target
 * caller / backwards compatibility (returns the first of the list).
 */
export async function loadCampaignByEntryGroup(
  db: PrismaClient,
  accountId: string,
  entryGroupJid: string,
): Promise<CampaignSnapshot | null> {
  const all = await loadCampaignsByEntryGroup(db, accountId, entryGroupJid);
  return all[0] ?? null;
}

/**
 * Resolves ALL ACTIVE campaigns (status active, state active) listening to an
 * entry group and returns their snapshots (the worker's `onInbound` ingest
 * route). `entryGroupJid` is NOT unique → an inbound link fans into EACH
 * returned campaign (each has its own round cursor + link-status). Ordered
 * oldest-first (createdAt asc) for a stable, deterministic fan-out order. Empty
 * list → `onInbound` returns `ignored_no_campaign`.
 */
export async function loadCampaignsByEntryGroup(
  db: PrismaClient,
  accountId: string,
  entryGroupJid: string,
): Promise<CampaignSnapshot[]> {
  return withAccount(
    accountId,
    async (tx) => {
      const targets = await tx.campaign.findMany({
        where: {
          accountId,
          status: "active",
          state: "active",
          entryGroupJid,
        },
        include: SNAPSHOT_INCLUDE,
        orderBy: { createdAt: "asc" },
      });
      const snapshots: CampaignSnapshot[] = [];
      for (const target of targets) {
        snapshots.push(await buildSnapshot(tx, accountId, target));
      }
      return snapshots;
    },
    db,
  );
}
