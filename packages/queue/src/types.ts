// Public types of @divulga/queue — the API of the QUEUE substrate.
//
// The queue is PASSIVE and PULL-based: stores / delivers-once / claim-lease-per-job.
// It does NOT push. It does NOT know about chip/product/campaign (the `post` travels opaque
// inside the Job). It offers the primitives: deposit / cancel / reserveNext (the claim) /
// ack / nack + per-campaign release/gate + feedback routing.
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

/**
 * The Job as the QUEUE surfaces it on a `Reservation` — the contract envelope
 * PLUS the queue-owned `round_at` (the immutable round schedule). The runner reads
 * `reservation.job.round_at` to anchor the per-campaign interval gate (INVARIANT C,
 * Open Risk #2). The contract `Job` does not carry `round_at` (it's queue state),
 * so we widen here. `round_at` is null only for legacy/free-pass rows born at `now`.
 */
export type QueueJob = Job & { round_at: Date | null };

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
  /** The chip pulling (the consumer). It takes the per-job lease on its claim. */
  chip: ChipId;
  /** Groups this chip covers RIGHT NOW (membership × assignment). The claim is
   *  scoped to these groups; work binds to `group_id` so any covering chip can
   *  re-claim a re-pooled job (correct failover). */
  coveredGroups: GroupId[];
  /** Visibility timeout of this claim (the job lease). Default = LEASE_TTL_MS. */
  lease_ttl_ms?: number;
  /**
   * Transactional hook run INSIDE the reservation TX, AFTER claiming the job
   * (locked_by/lease_id/lease_expires_at set) and BEFORE the commit. Receives the
   * Prisma `tx` and the assembled `Reservation`. Whatever it writes commits
   * ATOMICALLY with the reservation (same Postgres transaction) — it is the seam
   * that fuses reservation + dispatch (balance debit + dispatch INSERT) and closes
   * the double-send/double-count bug-door.
   *
   *  - Throwing an exception aborts the entire TX → the reservation does NOT
   *    happen and the error propagates to the caller.
   *  - Returning `{ abort: true }` performs a CLEAN rollback (no error): the pull
   *    reserves nothing, `reserveNext` returns `null` and the row stays unclaimed
   *    (e.g. balance hit zero in the race).
   */
  onReserve?: (
    tx: Prisma.TransactionClient,
    reservation: Reservation,
  ) => Promise<{ abort?: boolean } | void>;
}

export interface Reservation {
  /** Full envelope (opaque post included) PLUS `round_at` (queue state). */
  job: QueueJob;
  job_id: JobId;
  /** The group (lane) the job came from. */
  group_id: GroupId;
  /** Lease token of this claim (for ack/nack — anti-ABA CAS on lease_id). */
  lease_id: string;
  lease_expires_at: Date;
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
  /** The CLAIM: atomically lease the next due job for one of the chip's groups. */
  reserveNext(req: ReservationReq): Promise<Reservation | null>;
  /** ack carries `lease_id` — CAS so a stale lease closes nothing. */
  ack(account_id: AccountId, ack: import("@divulga/contracts").ChipAck): Promise<void>;
  /** nack carries `lease_id` — CAS so a stale lease closes nothing. */
  nack(account_id: AccountId, nack: import("@divulga/contracts").ChipNack): Promise<void>;

  // per-campaign INVARIANT C (interval clock)
  /** Release step (~1s loop): advance each campaign's `current_round_at` to the
   *  next due round when the dispatch gate has elapsed. Returns the campaign ids
   *  advanced. */
  releaseRound(account_id: AccountId): Promise<{ advanced: string[] }>;
  /** Gate anchor: on the FIRST actual send of the current round, set the campaign's
   *  dispatch gate to now + intervalMs (idempotent across concurrent sends). */
  advanceCampaignGate(
    account_id: AccountId,
    campaign_id: string,
    sentRoundAt: Date,
  ): Promise<void>;

  // feedback (queue → producer)
  onTerminal(cb: TerminalListener): Unsubscribe;
}
