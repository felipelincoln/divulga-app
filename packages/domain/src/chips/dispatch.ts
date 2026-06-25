// DISPATCH — the ATOMIC, idempotent send step. DESIGN §2 / §4.
//
// Closes bug-door #1 (double-send/double-count): the balance DEBIT and the dispatch
// RECORD commit in the SAME transaction that holds the job FOR UPDATE and marks it
// `on_lease` — via the queue's `aoReservar` seam. Failover only moves NON-dispatched
// jobs; a dispatched job is PINNED to its number (only it retries).
//
// Closes bug-door #2 (duplicate in the group): messageId = f(job_id) deterministic
// (the same number's retry reuses the same messageId → WhatsApp dedupes) and
// `send_called` is marked BEFORE touching the transport (pre/post-send barrier).

import type { Prisma, PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import type { ChipId, JobId, Reservation } from "@divulga/queue";

import { deriveMessageId } from "./message-id.js";

/** Dispatch record already written (read by job_id). */
export interface DispatchRow {
  jobId: string;
  chipId: string;
  messageId: string;
  sendCalled: boolean;
  ackReceived: boolean;
}

export interface DispatchStoreDeps {
  db: PrismaClient;
}

/**
 * Store for the chips domain's dispatch state. Composes the atomic step (inside the
 * reservation TX) and the short post-reservation steps (send_called / ack / revert).
 */
export class DispatchStore {
  private readonly db: PrismaClient;

  constructor(deps: DispatchStoreDeps) {
    this.db = deps.db;
  }

  /**
   * ATOMIC dispatch step — runs INSIDE the reservation TX (aoReservar callback).
   * Order: (a) conditional balance debit (UPDATE consumed<limit), (b) idempotent
   * dispatch INSERT keyed by job_id (ON CONFLICT DO NOTHING).
   *
   * Returns `{abort:true}` IF the balance hit zero in the race (0 rows on the debit)
   * → the queue does a clean rollback and the lane stays intact (chip full).
   */
  async dispatchInTx(
    tx: Prisma.TransactionClient,
    reservation: Reservation,
    chipId: ChipId,
    day: Date,
    now: Date,
  ): Promise<{ abort?: boolean }> {
    const messageId = deriveMessageId(reservation.job_id);

    // (a) Atomic conditional DEBIT: only debits if there's still balance. NEVER overflows.
    const deb = await tx.$executeRaw`
      UPDATE daily_balance
      SET consumed = consumed + 1, updated_at = ${now}
      WHERE chip_id = ${chipId} AND day = ${day}::date
        AND consumed < effective_limit
    `;
    if (deb === 0) return { abort: true }; // filled up in the race → clean rollback

    // (b) Dispatch RECORD — idempotent by job_id. send_called/ack=false.
    await tx.$executeRaw`
      INSERT INTO dispatch
        (job_id, account_id, chip_id, message_id, batch_id,
         send_called, ack_received, dispatched_at, created_at, updated_at)
      VALUES (${reservation.job_id}, ${reservation.job.account_id}, ${chipId},
              ${messageId}, ${reservation.job.batch_id},
              false, false, ${now}, ${now}, ${now})
      ON CONFLICT (job_id) DO NOTHING
    `;
    return {};
  }

  /** Reads the dispatch record of a job (null if not yet dispatched). */
  async readDispatch(
    accountId: string,
    jobId: JobId,
  ): Promise<DispatchRow | null> {
    return withAccount(
      accountId,
      async (tx) => {
        const d = await tx.dispatch.findUnique({
          where: { jobId },
          select: {
            jobId: true,
            chipId: true,
            messageId: true,
            sendCalled: true,
            ackReceived: true,
          },
        });
        return d as DispatchRow | null;
      },
      this.db,
    );
  }

  /**
   * Pre/post-send BARRIER: marks send_called=true in a short, isolated commit.
   * Only AFTER this commit is the transport touched. A crash after this ⇒ dispatch_uncertain.
   */
  async markSendCalled(accountId: string, jobId: JobId, now: Date): Promise<void> {
    await withAccount(
      accountId,
      (tx) => tx.$executeRaw`
        UPDATE dispatch SET send_called = true, updated_at = ${now}
        WHERE job_id = ${jobId}
      `,
      this.db,
    );
  }

  /**
   * Reverts send_called=false — used in the SYNCHRONOUS NotConnected case (the wire
   * provably wasn't touched). Preserves the invariant "send_called ⇒ wire possibly
   * touched": if the number dies now, the reaper reopens failover.
   */
  async revertSendCalled(accountId: string, jobId: JobId, now: Date): Promise<void> {
    await withAccount(
      accountId,
      (tx) => tx.$executeRaw`
        UPDATE dispatch SET send_called = false, updated_at = ${now}
        WHERE job_id = ${jobId}
      `,
      this.db,
    );
  }

  /** Marks ack_received=true after the SendAck (before closing the job in the queue). */
  async markAckReceived(accountId: string, jobId: JobId, now: Date): Promise<void> {
    await withAccount(
      accountId,
      (tx) => tx.$executeRaw`
        UPDATE dispatch SET ack_received = true, updated_at = ${now}
        WHERE job_id = ${jobId}
      `,
      this.db,
    );
  }
}
