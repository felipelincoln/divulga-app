// @divulga/queue — the QUEUE substrate: Postgres SELECT ... FOR UPDATE SKIP LOCKED.
//
// The queue is PASSIVE and PULLED. It does not push, knows nothing of
// chip/product/campaign (the `post` travels opaque inside the Job). Durable truth
// in the `job` + `job_tombstone` + `lane_lease` tables (Postgres, per-account_id
// RLS via withAccount). Redis stays OFF the queue path (a reasoned reversal of the
// PLAN's BullMQ).
//
// API: createQueue({ db }) → Queue with deposit / cancel / reserveNext / ack /
// nack + lane lease cycle + tickGating + reapers + onTerminal.

export const PACKAGE_NAME = "@divulga/queue";

export { createQueue, intervalReleased } from "./queue.js";
export type {
  Queue,
  DepositResult,
  CancelResult,
  ReservationReq,
  Reservation,
  LaneLease,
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
