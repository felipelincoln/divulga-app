// CHIP RUNNER — the consumption loop of ONE chip. DESIGN §1 / §4.
//
// Async clock-driven loop (never busy-wait). Owns: 1 Transport, 1 session
// machine, 1 cadence. Canonical order:
//
//   session gate → cadence gate → balance gate →
//   [reserveBlast FIRST, then per-campaign reserveNext (per-round GCRA gate) —
//    TX: FOR UPDATE SKIP LOCKED → claim (locked_by/lease_id) → debit + INSERT
//    dispatch → commit] →
//   send_called=true (commit) → transport.send → ack_received + queue.ack →
//   registerSend(jitter floor). The per-round interval lives in the GCRA gate
//   (queue.reserveNext advances next_allowed_at when a round opens).
//
// Failure paths handled in §4 (NotConnected/NotParticipant/SendFailed, balance
// hit zero in the race). Failover is the Reaper's job (per-job lease expiry).

import type { Jid, SendContent, SendErrorResult } from "@divulga/contracts";
// Ids in the flavor the queue objects carry (matches Reservation without casts).
import type { ChipId, AccountId, Queue, GroupId, Reservation } from "@divulga/queue";
import type { LabeledTransport } from "@divulga/transport";

import { Cadence } from "./cadence.js";
import { DispatchStore } from "./dispatch.js";
import { deriveMessageId } from "./message-id.js";

export interface ChipSnapshot {
  id: ChipId;
  accountId: string;
  /** Destination JID per group (membership). */
  groupJid: (group: GroupId) => Jid;
}

export interface ChipRunnerDeps {
  chip: ChipSnapshot;
  queue: Queue;
  transport: LabeledTransport;
  dispatchStore: DispatchStore;
  cadence: Cadence;
  /** Groups the chip covers NOW (membership × assignment). */
  lanes: () => GroupId[];
  /**
   * Campaigns this chip may currently consume (supervisor's active campaigns ∩
   * this chip's lanes), each with the account tz the GCRA gate evaluates the
   * window in. The runner iterates them ordered by their oldest pending job
   * (anti-starvation) and runs the per-round gate on each. Re-derived live at the
   * same cadence as `lanes`. Empty → no campaign work this tick (blasts may still
   * fire). */
  eligibleCampaigns: () => Promise<Array<{ campaignId: string; tz: string }>>;
  /**
   * Account IANA timezone — the INDEPENDENT tz the blast gate evaluates the
   * window/week_days in. Decoupled from `eligibleCampaigns` so a quick_blast is
   * never starved by the absence of an active campaign (blast-first must not
   * depend on any campaign existing). Same value the campaign tz carries. */
  accountTz: () => string;
  /** Is the session open? (session gate) */
  sessionOpen: () => boolean;
  /** Remaining balance for the day (>0 = may send). */
  remainingBalance: () => Promise<number>;
  /** Balance day in the account's timezone (key of the atomic debit). */
  day: () => Date;
  /** Job lease TTL for this pull. */
  leaseTtlMs: number;
  /** Wait when full (until the daily reset, approximate). */
  fullWaitMs?: number;
  /** Short backoff when the pull returns null (lane empty/contended). */
  emptyBackoffMs?: number;
  /** Cap on retries of the SAME number for a job before nack. */
  retryCap?: number;
  /**
   * OPTIONAL hook after a successful ack (additive side effect). The runner is
   * pure domain and knows nothing of SSE/`bus`; the wiring (apps/workers) ties
   * this to `pub.balance(chipId, ...)`. Best-effort: does NOT alter the send path.
   */
  onSendOk?: (chipId: ChipId, groupId: GroupId) => void;
  /**
   * OPTIONAL hook after a confirmed ack (additive side effect). When the job's
   * ack finally arrives, controls/revert may have marked a "revoke-on-confirm"
   * for it: the wiring (apps/workers) ties this to `revokeOnConfirm`, which
   * fires the revoke now. Best-effort/additive: does NOT alter the send path.
   * No-op when there is no pending mark.
   */
  onAckConfirmed?: (jobId: string) => void;
  /**
   * Membership self-healing: the send PROVED the chip is no longer in the group
   * (NotParticipant) → persist participates=false (and re-evaluate membership).
   * Best-effort; does not alter the send path. §refresh-membros.
   */
  onNotParticipant?: (chipId: ChipId, groupId: GroupId) => void;
  now?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(onDone, ms);
    function onDone(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", onDone);
      resolve();
    }
    signal.addEventListener("abort", onDone, { once: true });
  });
}

export class ChipRunner {
  private readonly d: ChipRunnerDeps;
  private readonly now: () => Date;
  private readonly sleep: (ms: number, s: AbortSignal) => Promise<void>;
  /** Retry count of the SAME number per job. */
  private readonly retries = new Map<string, number>();

  constructor(deps: ChipRunnerDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /** Runs the loop until the AbortSignal fires. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.consumptionTick(signal);
      } catch (e) {
        // RESILIENCE: a thrown tick (transient DB/balance/transport error during
        // e.g. post-pairing libsignal churn) must NEVER kill the loop. Log with
        // the chip id, back off, and CONTINUE — the supervisor relies on run()
        // staying alive while the chip is active.
        console.error(`[runner] chip ${this.d.chip.id} tick failed`, e);
        await this.sleep(this.d.emptyBackoffMs ?? 300, signal);
      }
    }
  }

  /** One iteration of the loop (exposed for deterministic tests). */
  async consumptionTick(signal: AbortSignal): Promise<void> {
    // 1. Session gate.
    if (!this.d.sessionOpen()) {
      await this.sleep(this.d.emptyBackoffMs ?? 300, signal);
      return;
    }

    // 2. Cadence gate — wait out the floor (never pull early).
    const wait = this.d.cadence.waitMs(this.d.chip.id, this.now());
    if (wait > 0) {
      await this.sleep(wait, signal);
      return;
    }

    // 3. Balance gate — a full chip releases its lanes and sleeps until reset.
    const balance = await this.d.remainingBalance();
    if (balance <= 0) {
      await this.sleep(this.d.fullWaitMs ?? 60_000, signal);
      return;
    }

    // 4. Reserve + Dispatch (atomic SEAM).
    const day = this.d.day();
    const now = this.now();
    const lanes = this.d.lanes();
    const accountId = this.d.chip.accountId as AccountId;
    const onReserve = (tx: Parameters<NonNullable<Parameters<Queue["reserveNext"]>[0]["onReserve"]>>[0], r: Reservation) =>
      this.d.dispatchStore.dispatchInTx(tx, r, this.d.chip.id, day, now);

    // 4a. BLAST FIRST — a denied/empty campaign gate must NOT starve a ready blast.
    //     reserveBlast applies INV.A + the job's own blast_policy window, no gate.
    //     The window tz comes from the INDEPENDENT accountTz dep (NOT from any
    //     eligible campaign): a quick_blast must fire even when no campaign exists,
    //     so the blast claim runs UNCONDITIONALLY every tick.
    const campaigns = await this.d.eligibleCampaigns();
    let reservation: Reservation | null = await this.d.queue.reserveBlast({
      account_id: accountId,
      chip: this.d.chip.id,
      coveredGroups: lanes,
      tz: this.d.accountTz(),
      lease_ttl_ms: this.d.leaseTtlMs,
      onReserve,
    });

    // 4b. GATED CAMPAIGNS — iterate in the dep's order (oldest pending first,
    //     anti-starvation). The first that yields a claim wins this tick.
    if (!reservation) {
      for (const c of campaigns) {
        reservation = await this.d.queue.reserveNext({
          account_id: accountId,
          chip: this.d.chip.id,
          coveredGroups: lanes,
          campaignId: c.campaignId,
          tz: c.tz,
          lease_ttl_ms: this.d.leaseTtlMs,
          onReserve,
        });
        if (reservation) break;
      }
    }

    // 5. null → empty/contended lane or balance hit zero in the race.
    if (!reservation) {
      await this.sleep(this.d.emptyBackoffMs ?? 300, signal);
      return;
    }

    // 6. send_called + send.
    await this.send(reservation, signal);
  }

  private async send(reservation: Reservation, signal: AbortSignal): Promise<void> {
    const accountId = this.d.chip.accountId;
    const jobId = reservation.job_id;
    const messageId = deriveMessageId(jobId);
    const jid = this.d.chip.groupJid(reservation.group_id);
    const content = reservation.job.post as SendContent;

    // BARRIER: mark send_called BEFORE touching the transport.
    await this.d.dispatchStore.markSendCalled(accountId, jobId, this.now());

    try {
      await this.d.transport.send(jid, content, messageId);
    } catch (e) {
      await this.handleSendError(reservation, e as SendErrorResult);
      return;
    }

    // Observability: one concise line per successful wire send (chip, group, job,
    // wall-clock) — lets us verify per-round jitter + inter-round interval spacing.
    console.info(
      `[send] chip=${this.d.chip.id} group=${reservation.group_id} job=${jobId} ${new Date().toISOString()}`,
    );

    // Success: ack_received + close the job in the queue (delivered) + schedule next.
    // RESILIENCE: the message is ALREADY on the wire. A throw in this post-send
    // bookkeeping must not escape and kill the loop — log + continue. If the ack
    // doesn't persist, the lease expires and dedupe (same messageId) protects
    // against a duplicate resend.
    try {
      await this.d.dispatchStore.markAckReceived(accountId, jobId, this.now());
      await this.d.queue.ack(accountId as AccountId, {
        type: "ack",
        job_id: jobId,
        terminal: "delivered",
        lease_id: reservation.lease_id,
      });
    } catch (e) {
      console.error(`[runner] chip ${this.d.chip.id} post-send ack ${jobId}`, e);
    }
    this.retries.delete(jobId);
    // Jitter floor only (the per-round interval is owned by the GCRA gate inside
    // the claim — the gate advanced next_allowed_at when this round opened, so the
    // runner no longer anchors any campaign interval here).
    this.d.cadence.registerSend(this.d.chip.id, this.now());
    // Additive post-ack hook (publishes live balance at the edge + logs the send;
    // no-op if unwired). Carries the group so the chip event log can name it.
    this.d.onSendOk?.(this.d.chip.id, reservation.group_id);
    // Additive post-ack hook: fires revoke-on-confirm for this job (controls may
    // have marked it "in flight"). No-op if unwired / no pending mark.
    this.d.onAckConfirmed?.(jobId);
    void signal;
  }

  private async handleSendError(reservation: Reservation, error: SendErrorResult): Promise<void> {
    const accountId = this.d.chip.accountId;
    const jobId = reservation.job_id;
    const type = error?.error;

    if (type === "NotConnected") {
      // Wire NOT touched (synchronous pre-wire error). Revert send_called and
      // re-loop; if the number dies now, the reaper sees dispatched without
      // send_called → reopens failover (preserves "send_called ⇒ wire possibly
      // touched").
      // RESILIENCE: a throw here must not escape the loop — log + continue; the
      // lease expires and the SAME number retries (dedupe protects against resend).
      try {
        await this.d.dispatchStore.revertSendCalled(accountId, jobId, this.now());
      } catch (e) {
        console.error(`[runner] chip ${this.d.chip.id} revert send_called ${jobId}`, e);
      }
      return;
    }

    if (type === "NotParticipant") {
      // Membership rotted for this number. The job is PINNED to it and it won't
      // deliver → definitive failure of this number for this job → terminal nack.
      // RESILIENCE: guard the nack — a throw must not kill the loop (lease expiry
      // covers a missed nack).
      try {
        await this.d.queue.nack(accountId as AccountId, {
          type: "nack",
          job_id: jobId,
          terminal: "not_delivered",
          reason: "not_participant",
          lease_id: reservation.lease_id,
        });
      } catch (e) {
        console.error(`[runner] chip ${this.d.chip.id} nack not_participant ${jobId}`, e);
      }
      this.retries.delete(jobId);
      // Runtime proof the chip left the group → self-heal the coverage.
      this.d.onNotParticipant?.(this.d.chip.id, reservation.group_id);
      return;
    }

    // SendFailed / exception: the wire MAY have been touched. Do NOT resend via
    // another number. Retry on the SAME number up to the cap; then terminal nack.
    const n = (this.retries.get(jobId) ?? 0) + 1;
    this.retries.set(jobId, n);
    const cap = this.d.retryCap ?? 3;
    if (n >= cap) {
      // RESILIENCE: guard the terminal nack — a throw must not kill the loop.
      try {
        await this.d.queue.nack(accountId as AccountId, {
          type: "nack",
          job_id: jobId,
          terminal: "not_delivered",
          reason: `send_falhou_${cap}x`,
          lease_id: reservation.lease_id,
        });
      } catch (e) {
        console.error(`[runner] chip ${this.d.chip.id} nack send_failed ${jobId}`, e);
      }
      this.retries.delete(jobId);
    }
    // Otherwise: let the job lease expire; the SAME number retries (reuses
    // messageId; WhatsApp deduplicates). The reaper does not reopen for another
    // number.
  }
}
