// @divulga/queue — the QUEUE substrate: Postgres SELECT ... FOR UPDATE SKIP LOCKED.
//
// The queue is PASSIVE and PULLED. It does not push, knows nothing of
// chip/product/campaign (the `post` travels opaque inside the Job). Durable truth
// in the `job` + `job_tombstone` tables (Postgres, per-account_id RLS via
// withAccount). The queue is Postgres-only — the job/tombstone truth lives in PG;
// no external broker on the queue path (FOR UPDATE SKIP LOCKED + a visibility-timeout lease).
//
// API: createQueue({ db }) → Queue with deposit / cancel / reserveNext (campaign
// claim, per-round GCRA gate) / reserveBlast (quick-blast claim) / ack / nack +
// onTerminal.

export const PACKAGE_NAME = "@divulga/queue";

export { createQueue, terminalPendingJobs, jobStatusesByBatch } from "./queue.js";
export type {
  Queue,
  DepositResult,
  CancelResult,
  ReservationReq,
  Reservation,
  QueueJob,
  TerminalListener,
  Unsubscribe,
  // The id flavor that the queue's OBJECTS (Job/Reservation) carry — derived from
  // those objects' fields (Zod flavor). Consumers that touch Reservation should use
  // THESE aliases to match without casts (see the note in types.ts).
  JobId,
  AccountId,
  GroupId,
  ChipId,
} from "./types.js";
