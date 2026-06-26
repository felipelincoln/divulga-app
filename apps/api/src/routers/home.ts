// @divulga/api — HOME: home screen summary + chip activity.
//
// Aggregated numbers under withAccount (per-account RLS):
//  - connected chips (open WhatsApp session),
//  - active covered groups (state=active + participant membership),
//  - total members (sum of the membersCount of the active covered groups),
//  - derived stats: sends today, groups-per-chip, members-per-group.
// The membersCount is the discovery snapshot (reconcileMembership).
//
// `chipActivityToday` returns the per-chip, per-hour delivered-send counts for
// TODAY (in the account timezone) — the shape feeds a stacked area chart on the
// home screen. Source = Dispatch.dispatchedAt, so the summary's `sendsToday`
// total EXACTLY equals the sum of this chart.

import { withAccount, Prisma } from "@divulga/db";
import { dayInTz } from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

/** The account timezone (fallback America/Sao_Paulo) — used for "today". */
async function accountTz(
  tx: Prisma.TransactionClient,
  accountId: string,
): Promise<string> {
  const account = await tx.account.findUnique({
    where: { id: accountId },
    select: { timezone: true },
  });
  return account?.timezone ?? "America/Sao_Paulo";
}

export const homeRouter = router({
  summary: publicProcedure.query(async ({ ctx }) => {
    return withAccount(
      ctx.accountId,
      async (tx) => {
        const tz = await accountTz(tx, ctx.accountId);
        const startOfToday = dayInTz(new Date(), tz);

        const [connectedChips, groupsAgg, coverageCount, sendsToday] =
          await Promise.all([
            tx.chip.count({
              where: { accountId: ctx.accountId, sessionState: "open" },
            }),
            tx.group.aggregate({
              where: {
                accountId: ctx.accountId,
                state: "active",
                membership: { in: ["active", "curated", "full"] },
              },
              _count: { _all: true },
              _sum: { membersCount: true },
            }),
            // Coverage assignments (this chip can send to this group) for chips
            // with an open session — the basis for "groups per connected chip".
            tx.chipGroup.count({
              where: {
                accountId: ctx.accountId,
                chip: { sessionState: "open" },
              },
            }),
            // Sends today = delivered dispatches stamped today (in tz). Same
            // source as the chart, so card-total == chart-total.
            tx.dispatch.count({
              where: {
                accountId: ctx.accountId,
                despachadoEm: { gte: startOfToday },
              },
            }),
          ]);

        const activeCoveredGroups = groupsAgg._count._all;
        const totalMembers = groupsAgg._sum.membersCount ?? 0;

        const groupsPerChip =
          connectedChips > 0 ? Math.round(coverageCount / connectedChips) : 0;
        const membersPerGroup =
          activeCoveredGroups > 0
            ? Math.round(totalMembers / activeCoveredGroups)
            : 0;

        return {
          connectedChips,
          activeCoveredGroups,
          totalMembers,
          sendsToday,
          groupsPerChip,
          membersPerGroup,
        };
      },
      ctx.db,
    );
  }),

  // Per-chip, per-hour delivered-send counts for TODAY (in the account tz).
  // Shape is ready for a stacked area chart: one `data` entry per hour bucket
  // from 00:00 through the current hour (zeros filled), each connected chip
  // present as a key. Source: Dispatch.dispatchedAt >= start-of-today-in-tz.
  chipActivityToday: publicProcedure.query(async ({ ctx }) => {
    return withAccount(
      ctx.accountId,
      async (tx) => {
        const tz = await accountTz(tx, ctx.accountId);
        const now = new Date();
        const startOfToday = dayInTz(now, tz);

        // Connected chips define the series (keys) of the chart.
        const chips = await tx.chip.findMany({
          where: { accountId: ctx.accountId, sessionState: "open" },
          select: { id: true, label: true },
          orderBy: { label: "asc" },
        });

        // Today's dispatches; bucket by the HOUR (in tz) of dispatchedAt.
        const dispatches = await tx.dispatch.findMany({
          where: {
            accountId: ctx.accountId,
            despachadoEm: { gte: startOfToday },
          },
          select: { chipId: true, despachadoEm: true },
        });

        const chipIds = new Set(chips.map((c) => c.id));
        const hourFmt = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          hour: "2-digit",
          hour12: false,
        });
        const hourInTz = (d: Date): number => {
          // en-GB 2-digit hour → "00".."23" (midnight may render "24"); normalize.
          const h = parseInt(hourFmt.format(d), 10);
          return h % 24;
        };

        // counts[hour][chipId] = number of sends.
        const counts = new Map<number, Map<string, number>>();
        let maxHour = 0;
        for (const d of dispatches) {
          if (!chipIds.has(d.chipId)) continue; // only connected chips
          const h = hourInTz(d.despachadoEm);
          if (h > maxHour) maxHour = h;
          let byChip = counts.get(h);
          if (!byChip) {
            byChip = new Map();
            counts.set(h, byChip);
          }
          byChip.set(d.chipId, (byChip.get(d.chipId) ?? 0) + 1);
        }

        // Buckets run 00:00 through the current hour (in tz), zeros filled.
        const currentHour = hourInTz(now);
        const lastHour = Math.max(currentHour, maxHour);

        const data: Array<Record<string, number | string>> = [];
        for (let h = 0; h <= lastHour; h++) {
          const row: Record<string, number | string> = {
            hour: `${String(h).padStart(2, "0")}:00`,
          };
          const byChip = counts.get(h);
          for (const c of chips) {
            row[c.id] = byChip?.get(c.id) ?? 0;
          }
          data.push(row);
        }

        return {
          chips: chips.map((c) => ({ id: c.id, label: c.label })),
          data,
        };
      },
      ctx.db,
    );
  }),
});
