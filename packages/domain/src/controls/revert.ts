// CONTROLS §2 — REVERT. controles.md §"Reverter".
//
// Undoes an entire BATCH by batch_id (= campaign_id OR blast_id): cancels what
// hasn't gone out yet and revokes (deletes for everyone) what already went out —
// best-effort, within the WhatsApp window. Controls ACTS via the contract, never
// from inside:
//   - not yet dispatched → Queue.cancel(batch_id) (CAS pending→not_delivered +
//     tombstone). Anything `in_lease`/terminal the queue IGNORES.
//   - already sent (ack)  → Transport.revoke(jid, messageId) using the messageIds
//     from the dispatch map.
//   - in flight (send_called without ack, "dispatch_uncertain") → marks
//     REVOKE-ON-CONFIRM: when the ack/messageId arrives, the revoke fires
//     automatically (revokeOnConfirm). The job stays in the report
//     ("revocation_pending") — never silently vanishes.
//
// IDEMPOTENT by batch_id: the revert_batch is unique per (account × batch_id).
// Re-firing is safe — revoking a job that's already non-dispatchable is a no-op,
// and revoking an already-deleted message is a no-op/best-effort the transport
// absorbs. The report separates "out_of_window" (WhatsApp refused) from
// "not_actionable" (couldn't even try — queue unavailable / number logged out).
//
// PERSISTENCE NOTE (no new table): the "revoke-on-confirm" mark lives in the
// revert_batch's OWN report (item outcome="revocation_pending" with the revoke
// data embedded). revokeOnConfirm scans the batches looking for the job and, on
// revoking, rewrites the item as "revoked"/"out_of_window" — idempotent (an
// already-resolved item = no-op).

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Cancellation, Jid, MessageId, Transport } from "@divulga/contracts";

import { NOTIF_NOOP, type NotificationsPort } from "../notifications/port.js";

export interface RevertDeps {
  db: PrismaClient;
  queue: {
    cancel(
      accountId: string,
      target: Cancellation,
    ): Promise<{ cancelled: string[]; ignored: string[] }>;
  };
  /**
   * Resolves the Transport of the number that dispatched (only it can revoke).
   * Returns null if that number is unavailable/logged out (→ "not_actionable").
   */
  transportByChip: (chipId: string) => Transport | null;
  /** Resolves the group jid for a job (the revoke target). */
  groupJid: (groupId: string) => Promise<string | null>;
  /**
   * Notifications port (additive side effect). Default = no-op. Emits
   * `revert_partial` (entity=batch/batch_id) when the report has item(s) that
   * could NOT be reverted — "out_of_window" (WhatsApp refused) or
   * "not_actionable" (couldn't even try). Best-effort.
   *
   * NOTIF: the report's "revocation_pending" has NO type in the catalog of 12
   * (the doc marks it info/"self-resolving"); it already lives durably in the
   * batch item and resolves in `revokeOnConfirm`. No emitter here for now.
   */
  notif?: NotificationsPort;
  now?: () => Date;
}

/** Per-job outcome in the batch report. */
export type RevertOutcome =
  | "cancelled" // pending → not_delivered (tombstone)
  | "revoked" // already sent, revoke accepted within the window
  | "out_of_window" // tried to delete and WhatsApp refused
  | "not_actionable" // couldn't even try (queue/transport unavailable, number logged out)
  | "revocation_pending"; // in flight: revoke-on-confirm marked

export interface ReportItem {
  jobId: string;
  outcome: RevertOutcome;
  /** Embedded revoke data — present for pending items (revoke-on-confirm). */
  chipId?: string;
  messageId?: string;
  groupId?: string;
}

export interface RevertResult {
  batchId: string;
  report: ReportItem[];
  /** true if the batch already existed (idempotent re-fire) — report reused. */
  idempotent: boolean;
}

interface BatchDispatch {
  jobId: string;
  chipId: string;
  messageId: string;
  groupId: string;
  sendCalled: boolean;
  ackReceived: boolean;
  state: string;
  subState: string | null;
}

/**
 * Reverts an entire batch by batch_id. Idempotent: if a revert_batch already
 * exists for this batch_id, returns the existing report without re-running
 * effects.
 */
export async function revert(
  deps: RevertDeps,
  accountId: string,
  batchId: string,
): Promise<RevertResult> {
  const now = (deps.now ?? (() => new Date()))();

  // (0) IDEMPOTENCY by batch_id: batch already exists? Return the saved report.
  const existing = await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.findUnique({
        where: { accountId_batchId: { accountId, batchId } },
        select: { report: true },
      }),
    deps.db,
  );
  if (existing) {
    return {
      batchId,
      report: existing.report as unknown as ReportItem[],
      idempotent: true,
    };
  }

  // (1) CANCEL what hasn't dispatched yet — Queue.cancel(batch_id). The queue does
  //     the CAS pending→not_delivered + tombstone; in_lease/terminal becomes "ignored".
  let cancelled: string[] = [];
  let queueDown = false;
  try {
    const r = await deps.queue.cancel(accountId, {
      type: "batch_id",
      batch_id: batchId as never,
    });
    cancelled = r.cancelled;
  } catch {
    // Queue unavailable: we can neither cancel nor learn the state via the queue.
    queueDown = true;
  }
  const cancelSet = new Set(cancelled);

  // (2) READ the universe of dispatches + job state for the batch (map
  //     job_id↔messageId↔chip↔group). Joined by batch_id on the dispatch.
  const dispatches = await withAccount(
    accountId,
    (tx) => tx.$queryRaw<BatchDispatch[]>`
      SELECT d.job_id       AS "idPedido",
             d.chip_id         AS "chipId",
             d.message_id      AS "messageId",
             p.group_id        AS "grupoId",
             d.send_called    AS "sendChamado",
             d.ack_received    AS "ackRecebido",
             p.state          AS "state",
             p.sub_state      AS "subEstado"
      FROM dispatch d
      JOIN job p ON p.job_id = d.job_id
      WHERE d.account_id = ${accountId} AND d.batch_id = ${batchId}
    `,
    deps.db,
  );

  const report: ReportItem[] = [];

  // (3) Cancelled-by-queue jobs enter the report as "cancelled".
  for (const id of cancelled) {
    report.push({ jobId: id, outcome: "cancelled" });
  }

  // (4) Per dispatch, classify and fire the revoke.
  for (const d of dispatches) {
    if (cancelSet.has(d.jobId)) continue; // already counted as cancelled.

    // in flight (dispatched-without-ack): send_called && !ack → revoke-on-confirm.
    // The mark lives in the report item itself (embedded revoke data).
    if (d.sendCalled && !d.ackReceived) {
      report.push({
        jobId: d.jobId,
        outcome: "revocation_pending",
        chipId: d.chipId,
        messageId: d.messageId,
        groupId: d.groupId,
      });
      continue;
    }

    // already sent (ack received) → revoke by messageId via the sending number.
    if (d.ackReceived) {
      const outcome = await revokeNow(deps, d);
      report.push({ jobId: d.jobId, outcome });
      continue;
    }

    // dispatch recorded but send NOT called: the job never touched the wire. If the
    // queue didn't cancel it (in_lease at cancel time, or queue down), it's
    // not-actionable via revoke — the batch is best-effort and reports honestly.
    report.push({ jobId: d.jobId, outcome: "not_actionable" });
  }
  void queueDown;

  // (5) WRITE the revert_batch — the durable idempotency barrier per batch_id.
  await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.create({
        data: {
          accountId,
          batchId,
          report: report as unknown as object,
          createdAt: now,
        },
      }),
    deps.db,
  );

  // (6) NOTIFICATION (additive side effect): PARTIAL revert — part of the batch
  //     could not be undone (out of window / not actionable). Emits ONCE per
  //     batch (entity = batch_id). Best-effort, after the durable write.
  const partial = report.some(
    (i) => i.outcome === "out_of_window" || i.outcome === "not_actionable",
  );
  if (partial) {
    const notif = deps.notif ?? NOTIF_NOOP;
    await notif.emit({ type: "revert_partial", entityRef: batchId });
  }

  return { batchId, report, idempotent: false };
}

/**
 * Per-job idempotency barrier key (reuses the RevertBatch table, unique per
 * (account × batchId)). A single-dispatch revert is recorded under a synthetic
 * `job:<jobId>` batchId so re-firing returns the saved report without re-running
 * effects — same durable barrier the whole-batch revert uses, scoped to one job.
 */
function jobRevertKey(jobId: string): string {
  return `job:${jobId}`;
}

/**
 * Reverts ONE dispatch (single message) by job_id — the per-dispatch control for
 * the campaign log. Cancels the job if it never went out (Queue.cancel by
 * job_id) and revokes the sent message via the dispatching chip (reuses
 * `revokeNow`). Idempotent per job_id via a `job:<jobId>` RevertBatch row. Does
 * NOT touch the rest of the campaign.
 *
 * Classification mirrors `revert`:
 *  - cancelled by the queue → "cancelled";
 *  - in flight (send_called && !ack) → "revocation_pending" (revoke-on-confirm);
 *  - already sent (ack) → revokeNow → "revoked"/"out_of_window"/"not_actionable";
 *  - dispatch recorded but never sent → "not_actionable";
 *  - no dispatch and not cancellable → "not_actionable".
 */
export async function revertJob(
  deps: RevertDeps,
  accountId: string,
  jobId: string,
): Promise<RevertResult> {
  const now = (deps.now ?? (() => new Date()))();
  const batchId = jobRevertKey(jobId);

  // (0) IDEMPOTENCY by job: a prior revert of THIS job? Return its saved report.
  const existing = await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.findUnique({
        where: { accountId_batchId: { accountId, batchId } },
        select: { report: true },
      }),
    deps.db,
  );
  if (existing) {
    return {
      batchId,
      report: existing.report as unknown as ReportItem[],
      idempotent: true,
    };
  }

  // (1) CANCEL the single job if it hasn't dispatched yet (CAS pending→not_delivered).
  let cancelled = false;
  try {
    const r = await deps.queue.cancel(accountId, {
      type: "job_id",
      job_id: jobId as never,
    });
    cancelled = r.cancelled.includes(jobId);
  } catch {
    // Queue unavailable: fall through to the dispatch-based path.
  }

  const report: ReportItem[] = [];

  if (cancelled) {
    report.push({ jobId, outcome: "cancelled" });
  } else {
    // (2) READ this job's dispatch (if any) + state.
    const dispatches = await withAccount(
      accountId,
      (tx) => tx.$queryRaw<BatchDispatch[]>`
        SELECT d.job_id        AS "jobId",
               d.chip_id       AS "chipId",
               d.message_id    AS "messageId",
               p.group_id      AS "groupId",
               d.send_called   AS "sendCalled",
               d.ack_received  AS "ackReceived",
               p.state         AS "state",
               p.sub_state     AS "subState"
        FROM dispatch d
        JOIN job p ON p.job_id = d.job_id
        WHERE d.account_id = ${accountId} AND d.job_id = ${jobId}
      `,
      deps.db,
    );

    const d = dispatches[0];
    if (!d) {
      // No dispatch and the queue didn't cancel it (in_lease / queue down / unknown).
      report.push({ jobId, outcome: "not_actionable" });
    } else if (d.sendCalled && !d.ackReceived) {
      // in flight → revoke-on-confirm (mark embedded in the report item).
      report.push({
        jobId: d.jobId,
        outcome: "revocation_pending",
        chipId: d.chipId,
        messageId: d.messageId,
        groupId: d.groupId,
      });
    } else if (d.ackReceived) {
      // already sent → revoke by messageId via the dispatching number.
      const outcome = await revokeNow(deps, d);
      report.push({ jobId: d.jobId, outcome });
    } else {
      // dispatch recorded but send never called → not actionable via revoke.
      report.push({ jobId: d.jobId, outcome: "not_actionable" });
    }
  }

  // (3) WRITE the durable idempotency barrier for this job.
  await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.create({
        data: {
          accountId,
          batchId,
          report: report as unknown as object,
          createdAt: now,
        },
      }),
    deps.db,
  );

  // (4) NOTIFICATION (additive): partial single-job revert (couldn't undo).
  const partial = report.some(
    (i) => i.outcome === "out_of_window" || i.outcome === "not_actionable",
  );
  if (partial) {
    await (deps.notif ?? NOTIF_NOOP).emit({ type: "revert_partial", entityRef: batchId });
  }

  return { batchId, report, idempotent: false };
}

/**
 * REVOKE-ON-CONFIRM: hook called when the ack/messageId of an "in flight" job
 * finally arrives. Scans the revert batches for a pending item for this job; if
 * found, fires the revoke now and rewrites the item in the report. Idempotent:
 * an already-resolved item (non-pending) = no-op.
 *
 * Counterpart of the report's "revocation_pending": the chips domain's ack
 * handler calls this after recording the job's ack.
 */
export async function revokeOnConfirm(
  deps: RevertDeps,
  accountId: string,
  jobId: string,
): Promise<RevertOutcome | null> {
  // Locate the batch that contains a pending item for this job.
  const batches = await withAccount(
    accountId,
    (tx) =>
      tx.revertBatch.findMany({
        where: { accountId },
        select: { id: true, batchId: true, report: true },
      }),
    deps.db,
  );

  for (const batch of batches) {
    const rel = batch.report as unknown as ReportItem[];
    const idx = rel.findIndex(
      (i) => i.jobId === jobId && i.outcome === "revocation_pending",
    );
    if (idx < 0) continue;

    const item = rel[idx]!;
    const outcome = await revokeNow(deps, {
      jobId,
      chipId: item.chipId ?? "",
      messageId: item.messageId ?? "",
      groupId: item.groupId ?? "",
      sendCalled: true,
      ackReceived: true,
      state: "delivered",
      subState: null,
    });

    // Rewrite the resolved item in the report (idempotency: non-pending = stop).
    rel[idx] = { jobId, outcome };
    await withAccount(
      accountId,
      (tx) =>
        tx.revertBatch.update({
          where: { id: batch.id },
          data: { report: rel as unknown as object },
        }),
      deps.db,
    );
    return outcome;
  }

  return null; // no pending mark → idempotent no-op.
}

/**
 * Fires the revoke via the number that dispatched. Resolves the group jid and
 * the chip's transport; classifies the outcome:
 *  - number unavailable/logged out OR no jid → "not_actionable" (didn't try).
 *  - revoke threw → "out_of_window" (WhatsApp refused — best-effort).
 *  - revoke ok → "revoked".
 */
async function revokeNow(
  deps: RevertDeps,
  d: {
    jobId: string;
    chipId: string;
    messageId: string;
    groupId: string;
    sendCalled: boolean;
    ackReceived: boolean;
    state: string;
    subState: string | null;
  },
): Promise<RevertOutcome> {
  const transport = deps.transportByChip(d.chipId);
  if (!transport) return "not_actionable"; // only the sending number can revoke; logged out.

  const jid = await deps.groupJid(d.groupId);
  if (!jid) return "not_actionable";

  try {
    await transport.revoke(jid as Jid, d.messageId as MessageId);
    return "revoked";
  } catch {
    // best-effort: out of window / WhatsApp refused.
    return "out_of_window";
  }
}
