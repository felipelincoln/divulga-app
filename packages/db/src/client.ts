// @divulga/db — PrismaClient + per-account_id RLS helper.
//
// RLS (Row-Level Security) is enabled on the domain tables with the policy
// USING (account_id = current_setting('app.account_id')::uuid). Every operational
// query must run inside a transaction that set `app.account_id` via `SET LOCAL` —
// which is what `withAccount` does.
//
// Single-workspace for now (no auth): account_id = DEFAULT_ACCOUNT (env). But the
// multi-tenant axis already cuts across everything, so RLS is turned on from the
// start (01-data-model decision: "turn on per-account_id RLS now, even with an
// implicit account").

import { PrismaClient, Prisma } from "@prisma/client";

// Re-exports everything from the generated client (PrismaClient, Prisma, model types, enums).
export * from "@prisma/client";

/**
 * Singleton Prisma client (reused across hot-reloads in dev).
 */
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma: PrismaClient =
  globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

/**
 * Default account_id (single-workspace). Read from env; the fallback is a fixed
 * uuid used by the seed and by dev.
 */
export const DEFAULT_ACCOUNT: string =
  process.env.DEFAULT_ACCOUNT ?? "00000000-0000-0000-0000-000000000001";

/**
 * Runs `fn` inside a transaction that applies `SET LOCAL app.account_id`,
 * activating the RLS policies for the given account. Use ALWAYS when touching
 * domain tables under RLS.
 *
 *   await withAccount(accountId, (tx) => tx.campaign.findMany());
 *
 * `SET LOCAL` is scoped to the transaction — when it ends (commit/rollback) the
 * setting is discarded, preventing tenant leakage between requests.
 */
export async function withAccount<T>(
  accountId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  client: PrismaClient = prisma,
  // Override Prisma's defaults (5s/2s). Large transactions (e.g. reconciling
  // members of hundreds of groups) need more — otherwise P2028 rolls everything back.
  opts?: { timeout?: number; maxWait?: number },
): Promise<T> {
  return client.$transaction(
    async (tx) => {
      // set_config(name, value, is_local=true) == SET LOCAL, but safely
      // parameterizable (avoids injection in the setting name/value).
      await tx.$executeRaw`SELECT set_config('app.account_id', ${accountId}, true)`;
      return fn(tx);
    },
    opts,
  );
}
