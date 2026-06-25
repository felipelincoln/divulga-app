// PRODUCERS — RECEIPTS (onReceipts → read_receipt). integracao-zap.md §Receipts.
//
// PURE/testable consumer of the transport's `onReceipts` hook (wired per-chip at
// the edge, inside startChip). Receipts are RAW: volatile, partial and positive-
// only; a participant may fire `delivered` and then `read`. We persist a FLOOR of
// reach (not a census) in the append-ish `read_receipt` table.
//
// IDEMPOTENCY: UPSERT per (account × message_id × user_hash). COALESCE preserves
// the 1st non-null timestamp (delivered doesn't vanish when read arrives later).
// The user_jid (LID) is PSEUDONYMIZED via `deps.hashUser` (HMAC with the
// account's salt) → we keep only the `user_hash`, never the raw identifier (LGPD).
// A receipt WITHOUT identity (aggregate path, user_jid="") is DISCARDED —
// otherwise it becomes a phantom "" bucket.

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { ReceiptsEvent } from "@divulga/contracts";

export interface ReceiptsDeps {
  db: PrismaClient;
  now?: () => Date;
  /** Pseudonymizes the participant's identifier (HMAC with the account's salt). */
  hashUser: (lid: string) => string;
}

/**
 * Persists a batch of raw receipts. Best-effort by design — the edge wraps it in
 * try/catch so a receipt never takes down the runner. Each receipt becomes an
 * UPSERT idempotent per participant (pseudonymized).
 */
export async function persistReceipts(
  deps: ReceiptsDeps,
  accountId: string,
  receipts: ReceiptsEvent,
): Promise<void> {
  if (receipts.length === 0) return;
  const now = (deps.now ?? (() => new Date()))();
  await withAccount(
    accountId,
    async (tx) => {
      for (const r of receipts) {
        if (!r.user_jid) continue; // no identity → don't persist (avoids "" bucket)
        const userHash = deps.hashUser(r.user_jid);
        await tx.$executeRaw`
          INSERT INTO read_receipt
            (id, account_id, message_id, user_hash, delivered_at, read_at, coverage, created_at)
          VALUES
            (gen_random_uuid(), ${accountId}, ${r.message_id}, ${userHash},
             ${r.delivered_at ?? null}, ${r.read_at ?? null}, 'normal'::"ReceiptCoverage", ${now})
          ON CONFLICT (account_id, message_id, user_hash) DO UPDATE SET
            delivered_at = COALESCE(EXCLUDED.delivered_at, read_receipt.delivered_at),
            read_at      = COALESCE(EXCLUDED.read_at,      read_receipt.read_at)
        `;
      }
    },
    deps.db,
  );
}
