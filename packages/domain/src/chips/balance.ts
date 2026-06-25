// DAILY BALANCE — the SOLE source of the limit, debited atomically with the dispatch.
//
// Edge helpers: the "day in the account's timezone" (the daily_balance key) and the
// upsert/ensure of the day's row with the chip's effective limit. The DEBIT itself
// lives in DispatchStore.dispatchInTx (atomic with the reservation); here it's just
// the setup.

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import type { ChipId } from "@divulga/queue";

/**
 * The day (00:00 UTC) corresponding to `now` in the `tz` timezone. daily_balance.day
 * is a DATE in the account's timezone; here we normalize via Intl to the civil date
 * in that timezone and return it as a Date at UTC midnight (which Postgres stores as
 * ::date).
 */
export function dayInTz(now: Date, tz: string): Date {
  // en-CA yields YYYY-MM-DD; stable and parseable.
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return new Date(`${ymd}T00:00:00.000Z`);
}

export interface EnsureBalanceDeps {
  db: PrismaClient;
}

/**
 * Ensures the day's daily_balance row with the effective limit. Idempotent: if it
 * already exists, does NOT touch `consumed` (it may only update the effective limit
 * via the ramp).
 */
export async function ensureDayBalance(
  deps: EnsureBalanceDeps,
  accountId: string,
  chipId: ChipId,
  day: Date,
  effectiveLimit: number,
): Promise<void> {
  await withAccount(
    accountId,
    (tx) =>
      tx.dailyBalance.upsert({
        where: { chipId_day: { chipId, day } },
        update: { effectiveLimit },
        create: { chipId, day, accountId, consumed: 0, effectiveLimit },
      }),
    deps.db,
  );
}

/** Remaining balance for the day (limit - consumed); >0 means it can still send. */
export async function remainingBalance(
  deps: EnsureBalanceDeps,
  accountId: string,
  chipId: ChipId,
  day: Date,
): Promise<number> {
  return withAccount(
    accountId,
    async (tx) => {
      const s = await tx.dailyBalance.findUnique({
        where: { chipId_day: { chipId, day } },
        select: { consumed: true, effectiveLimit: true },
      });
      if (!s) return 0;
      return s.effectiveLimit - s.consumed;
    },
    deps.db,
  );
}
