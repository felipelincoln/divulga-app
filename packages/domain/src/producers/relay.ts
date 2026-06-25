// PRODUCERS §4 — RELAY outbox → queue (at-least-once, effective exactly-once).
//
// Drains `outbox` by calling `Queue.deposit`. Idempotency LIVES IN THE QUEUE
// (deposit: tombstone-check + createMany skipDuplicates), so the relay can be
// at-least-once without duplicating.
//
// Commit order (per row):
//   1. READ a batch of undelivered rows (claim with FOR UPDATE SKIP LOCKED).
//   2. DEPOSIT first (idempotent; respects tombstone) — commits in the queue's TX
//      BEFORE we mark the outbox.
//   3. ONLY THEN mark the outbox `delivered_to_queue = true`.
//
// Crash between 2 and 3 → on the next pass the row is still false, re-deposits →
// duplicate/tombstoned (no-op) → marks delivered. At-least-once in the relay,
// exactly-once in the effect (thanks to the deterministic job_id). Tombstone: if
// the job was cancelled, deposit returns `tombstoned` and does NOT resurrect it;
// the relay still marks the row delivered (work done).

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Queue } from "@divulga/queue";
import type { Job } from "@divulga/contracts";

export interface RelayDeps {
  db: PrismaClient;
  queue: Queue;
  now?: () => Date;
}

interface OutboxClaim {
  id: string;
  payload: unknown;
}

/**
 * Drains up to `batch` rows from ONE account's outbox (under RLS). Returns how
 * many were delivered to the queue on this pass. Idempotent: re-running is safe.
 */
export async function drainOutbox(
  deps: RelayDeps,
  accountId: string,
  batch = 100,
): Promise<number> {
  // 1. Claim with SKIP LOCKED (allows N workers without colliding on the same row).
  const rows = await withAccount(
    accountId,
    (tx) => tx.$queryRaw<OutboxClaim[]>`
      SELECT id, payload FROM outbox
      WHERE account_id = ${accountId} AND delivered_to_queue = false
      ORDER BY created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${batch}
    `,
    deps.db,
  );

  let delivered = 0;
  for (const row of rows) {
    // 2. DEPOSIT first (idempotent; deposited | duplicate | tombstoned — all
    //    "delivered successfully" from the relay's point of view).
    await deps.queue.deposit(row.payload as Job);

    // 3. ONLY THEN mark the outbox delivered.
    await withAccount(
      accountId,
      (tx) =>
        tx.outbox.update({
          where: { id: row.id },
          data: { deliveredToQueue: true },
        }),
      deps.db,
    );
    delivered++;
  }

  return delivered;
}

/**
 * Periodic relay loop (safety net; a LISTEN/NOTIFY edge on the outbox would give
 * low latency). Returns the stop function.
 */
export function startRelay(
  deps: RelayDeps,
  opts: {
    intervalMs: number;
    accounts: () => Promise<string[]>;
    batch?: number;
    onError?: (e: unknown) => void;
  },
): () => void {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const accounts = await opts.accounts();
      for (const accountId of accounts) {
        if (stopped) break;
        await drainOutbox(deps, accountId, opts.batch ?? 100);
      }
    } catch (e) {
      opts.onError?.(e);
    }
  };
  const handle = setInterval(() => void tick(), opts.intervalMs);
  return () => {
    stopped = true;
    clearInterval(handle);
  };
}
