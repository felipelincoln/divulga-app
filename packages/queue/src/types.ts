// Public types of @divulga/queue — the API of the QUEUE substrate.
//
// The queue is PASSIVE and PULL-based: stores / delivers-once / exclusive-consumption-per-lane.
// It does NOT push. It does NOT know about chip/product/campaign (the `post` travels opaque
// inside the Job). It only offers the primitives: deposit / cancel / reserveNext /
// ack / nack + lane lease cycle + gating tick + feedback routing.
//
// All domain types (Job, Cancellation, ChipAck/ChipNack,
// TerminalFeedback, branded ids) come from @divulga/contracts — the single source.

import type {
  TerminalFeedback,
  Job,
  DispatchRecord,
} from "@divulga/contracts";
import type { Prisma } from "@divulga/db";

// NOTE ON BRANDS: @divulga/contracts exposes TWO flavors of branded id — the
// exported manual types (JobId = string & {__brand}) and the Zod-inferred ones
// that the OBJECTS actually carry (string & BRAND<...>, coming from the schemas).
// The objects that flow through the queue (Job, ChipAck, Cancellation,
// TerminalFeedback) use the ZOD flavor. For a single consistent flavor across the
// whole queue — and so that Reservation.job_id matches Job.job_id without casts —
// we derive the ids from the fields of those objects (without importing zod directly).
export type JobId = Job["job_id"];
export type AccountId = Job["account_id"];
export type GroupId = Job["group_id"];
export type ChipId = DispatchRecord["chip_id"];

// ───────────────────────────────────────────────────────────────────────────
// deposit
// ───────────────────────────────────────────────────────────────────────────

/**
 * Result of the idempotent + tombstone-aware deposit:
 *  - deposited  : new job written (born eligible or awaiting-window).
 *  - duplicate  : already existed (at-least-once replay from the relay → no-op).
 *  - tombstoned : id already terminalized/cancelled — does NOT resurrect (replay = no-op).
 */
export type DepositResult =
  | { result: "deposited"; job_id: JobId }
  | { result: "duplicate"; job_id: JobId }
  | { result: "tombstoned"; job_id: JobId };

// ───────────────────────────────────────────────────────────────────────────
// cancel
// ───────────────────────────────────────────────────────────────────────────

/**
 * Result of the compare-and-set cancellation:
 *  - cancelled : ids that were `pending` (visible, outside a lease) and became
 *                terminal not_delivered + tombstone.
 *  - ignored   : ids that did NOT match the WHERE (in_lease / already terminal) —
 *                the decision is left to the consumer (ack/nack).
 */
export interface CancelResult {
  cancelled: JobId[];
  ignored: JobId[];
}

// ───────────────────────────────────────────────────────────────────────────
// reserveNext (the PULL primitive)
// ───────────────────────────────────────────────────────────────────────────

export interface ReservationReq {
  account_id: AccountId;
  /** Who is pulling (the consumer). Holds the lease on the lanes it serves. */
  owner: ChipId;
  /** Groups the chip covers RIGHT NOW (membership × assignment). */
  lanes: GroupId[];
  /** Visibility timeout of this pull (the job lease). */
  lease_ttl_ms: number;
  /**
   * If true (default), the pull tries to acquire the lease on lanes the owner
   * does not yet hold. If false, it only serves lanes whose lease already
   * belongs to this owner.
   */
  acquire_lease?: boolean;
  /** TTL of the lane lease when acquiring it (default = lease_ttl_ms). */
  lane_lease_ttl_ms?: number;
  /**
   * Transactional hook run INSIDE the reservation TX, AFTER marking the job
   * `in_lease` and BEFORE the commit. Receives the Prisma `tx` and the assembled
   * `Reservation`. Whatever it writes commits ATOMICALLY with the reservation
   * (same Postgres transaction) — it is the seam that fuses reservation +
   * dispatch (balance debit + dispatch INSERT) and closes the double-send/
   * double-count bug-door.
   *
   *  - Throwing an exception aborts the entire TX → the reservation does NOT
   *    happen and the error propagates to the caller.
   *  - Returning `{ abort: true }` performs a CLEAN rollback (no error): the pull
   *    reserves nothing, `reserveNext` returns `null` and the lane stays intact
   *    (e.g. balance hit zero in the race).
   */
  onReserve?: (
    tx: Prisma.TransactionClient,
    reservation: Reservation,
  ) => Promise<{ abort?: boolean } | void>;
}

export interface Reservation {
  /** Full envelope (opaque post included). */
  job: Job;
  job_id: JobId;
  /** The lane the job came from. */
  group_id: GroupId;
  /** Lease token of this job (for ack/nack — anti-ABA via the job epoch). */
  lease_id: string;
  lease_expires_at: Date;
  /**
   * Lanes whose lease THIS owner holds after the pull (group + epoch of the
   * lane lease acquired/renewed in this reservation). The consumer uses this to
   * feed the lane-lease heartbeat (renewLaneLease requires the exact epoch) —
   * WITHOUT it the heartbeat goes inert and the lane expires with the socket
   * alive (split-brain under the cadence floor). Includes this job's `group_id`
   * and any other held lanes. Empty only in queues that do no lane leasing.
   */
  held_lanes: ReadonlyArray<{ group: GroupId; epoch: number }>;
}

// ───────────────────────────────────────────────────────────────────────────
// lane lease (exclusive consumption) — the SAME lease that gives single-owner to
// the transport socket. Durable truth in `lane_lease` (Postgres), not a Redis lock.
// ───────────────────────────────────────────────────────────────────────────

export interface LaneLease {
  group_id: GroupId;
  account_id: AccountId;
  owner: ChipId;
  epoch: number;
  expires_at: Date;
}

// ───────────────────────────────────────────────────────────────────────────
// feedback (queue → producer)
// ───────────────────────────────────────────────────────────────────────────

export type Unsubscribe = () => void;
export type TerminalListener = (f: TerminalFeedback) => void;

// ───────────────────────────────────────────────────────────────────────────
// The public surface
// ───────────────────────────────────────────────────────────────────────────

export interface Queue {
  // deposit / cancellation (producer → queue)
  deposit(envelope: Job): Promise<DepositResult>;
  cancel(account_id: AccountId, target: import("@divulga/contracts").Cancellation): Promise<CancelResult>;

  // consumption (chips → queue)
  reserveNext(req: ReservationReq): Promise<Reservation | null>;
  ack(account_id: AccountId, ack: import("@divulga/contracts").ChipAck): Promise<void>;
  nack(account_id: AccountId, nack: import("@divulga/contracts").ChipNack): Promise<void>;

  // lane lease cycle (heartbeat / epoch / reaper)
  acquireLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    ttl_ms: number,
  ): Promise<LaneLease | null>;
  renewLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
    ttl_ms: number,
  ): Promise<boolean>;
  releaseLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
  ): Promise<void>;

  // maintenance (internal workers)
  reapStaleLeases(account_id: AccountId): Promise<GroupId[]>;
  /** Re-presents jobs whose job lease expired (back to eligible). */
  reapStaleJobs(account_id: AccountId): Promise<JobId[]>;
  /** Promotes awaiting-window → eligible respecting per-rate_key spacing. */
  tickGating(account_id: AccountId): Promise<JobId[]>;

  // feedback (queue → producer)
  onTerminal(cb: TerminalListener): Unsubscribe;
}
