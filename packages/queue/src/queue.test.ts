// DISPATCH CORE — queue claim/lease/release DB-backed tests (Phase 2 verify).
//
// Runs against the real docker Postgres (DATABASE_URL from .env, loaded by Prisma).
// Pillars (DISPATCH_REDESIGN §8):
//   A — INVARIANT A: ≤1 in-flight per group (the claim's NOT EXISTS).
//   C — INVARIANT C: per-campaign release step + dispatch gate (interval clock).
//   D — lease_id CAS on ack (anti-ABA).
//   catch-up-no-burst — releaseRound advances ONE round then STALLS without a send.

import { randomUUID } from "node:crypto";

import { beforeEach, afterAll, describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT, prisma, withAccount } from "@divulga/db";

import { createQueue } from "./queue.js";
import type { AccountId, GroupId, JobId } from "./types.js";
import { ACCOUNT, ensureAccount, createGroup, createChip, cleanup } from "./test-helpers.js";

// ───────────────────────────────────────────────────────────────────────────
// Fixtures local to this suite
// ───────────────────────────────────────────────────────────────────────────

const T0 = new Date("2026-01-01T12:00:00.000Z");
/** Deterministic clock injected into the queue. */
let CLOCK = T0;
const now = (): Date => CLOCK;

function setClock(d: Date): void {
  CLOCK = d;
}

const queue = createQueue({ db: prisma, now });

/** Creates a campaign row (= batch_id when source=campaign) with an interval. */
async function createCampaign(over: { id?: string; intervalMs?: number } = {}): Promise<string> {
  const id = over.id ?? randomUUID();
  await withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.campaign.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT,
        name: "camp-teste",
        templateBody: "{{titulo}}",
        window: { hour_start: 0, hour_end: 24 },
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
        intervalMs: over.intervalMs ?? 600_000,
      },
    }),
  );
  return id;
}

/** Inserts a pending job row directly (lets us pin round_at/source/batch_id). */
async function insertJob(opts: {
  group: GroupId;
  roundAt: Date;
  source: "campaign" | "quick_blast";
  batchId: string;
  jobId?: string;
  depositedAt?: Date;
}): Promise<string> {
  const jobId = opts.jobId ?? randomUUID();
  await withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.job.create({
      data: {
        jobId,
        accountId: DEFAULT_ACCOUNT,
        groupId: opts.group,
        source: opts.source,
        batchId: opts.batchId,
        rateKey: `rk-${jobId}`,
        post: { type: "card", text: "oi" },
        state: "pending",
        roundAt: opts.roundAt,
        depositedAt: opts.depositedAt ?? opts.roundAt,
      },
    }),
  );
  return jobId;
}

async function readJob(jobId: string) {
  return withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.job.findUnique({
      where: { jobId },
      select: { state: true, lockedBy: true, leaseId: true, leaseExpiresAt: true, roundAt: true },
    }),
  );
}

async function readCampaign(id: string) {
  return withAccount(DEFAULT_ACCOUNT, (tx) =>
    tx.campaign.findUnique({
      where: { id },
      select: { currentRoundAt: true, dispatchGateAt: true },
    }),
  );
}

/**
 * Clears every table that FK-references `group` or `campaign` (incl. stale rows
 * from prior dev/test runs) so the shared `cleanup()` group/chip deletes don't trip
 * a foreign-key constraint, then drops the campaigns. Order: children → parents.
 */
async function cleanupRefs(): Promise<void> {
  await withAccount(DEFAULT_ACCOUNT, async (tx) => {
    // Tables FK-referencing group/campaign (children first), then campaign itself.
    await tx.forceAction.deleteMany({});
    await tx.cooldownReservation.deleteMany({});
    await tx.affiliateLinkCache.deleteMany({});
    await tx.subidCampaignMap.deleteMany({});
    await tx.subidMap.deleteMany({});
    await tx.campaignLinkStatus.deleteMany({});
    await tx.campaignGroup.deleteMany({});
    await tx.groupAssignment.deleteMany({});
    await tx.blastGroup.deleteMany({});
    await tx.groupInviteCache.deleteMany({});
    await tx.redirectWrapper.deleteMany({});
    await tx.clickEvent.deleteMany({});
    await tx.inviteLinkGroup.deleteMany({});
    await tx.campaign.deleteMany({});
  });
}

beforeEach(async () => {
  await ensureAccount();
  await cleanupRefs();
  await cleanup();
  setClock(T0);
});

afterAll(async () => {
  await cleanupRefs();
  await cleanup();
  await prisma.$disconnect();
});

// ═══════════════════════════════════════════════════════════════════════════
// Pillar A — INVARIANT A (≤1 in-flight per group) + lowest round_at + FIFO
// ═══════════════════════════════════════════════════════════════════════════

describe("Pillar A — claim ordering + ≤1 in-flight per group", () => {
  it("claim picks the lowest round_at; a 2nd claim over the same group returns null; after ack the next is claimable", async () => {
    const g = await createGroup();
    const chip = await createChip();
    const blast = randomUUID();

    const early = new Date(T0.getTime() - 60_000); // older round
    const late = new Date(T0.getTime() - 10_000); // newer round
    const jobLate = await insertJob({ group: g, roundAt: late, source: "quick_blast", batchId: blast });
    const jobEarly = await insertJob({ group: g, roundAt: early, source: "quick_blast", batchId: blast });

    // 1) claim → lowest round_at (jobEarly) wins.
    const r1 = await queue.reserveNext({
      account_id: ACCOUNT,
      chip: chip as never,
      coveredGroups: [g],
    });
    expect(r1).not.toBeNull();
    expect(r1!.job_id).toBe(jobEarly);
    expect(r1!.job.round_at?.getTime()).toBe(early.getTime());
    const after1 = await readJob(jobEarly);
    expect(after1!.lockedBy).toBe(chip);
    expect(after1!.leaseId).toBe(r1!.lease_id);

    // 2) a 2nd claim over the SAME group with one in-flight → null (INVARIANT A).
    const r2 = await queue.reserveNext({
      account_id: ACCOUNT,
      chip: chip as never,
      coveredGroups: [g],
    });
    expect(r2).toBeNull();

    // 3) after ack of the first, the 2nd job becomes claimable.
    await queue.ack(ACCOUNT, { type: "ack", job_id: jobEarly as JobId, terminal: "delivered", lease_id: r1!.lease_id });
    const r3 = await queue.reserveNext({
      account_id: ACCOUNT,
      chip: chip as never,
      coveredGroups: [g],
    });
    expect(r3).not.toBeNull();
    expect(r3!.job_id).toBe(jobLate);
  });

  it("empty coveredGroups → null (no work scope)", async () => {
    const r = await queue.reserveNext({ account_id: ACCOUNT, chip: "x" as never, coveredGroups: [] });
    expect(r).toBeNull();
  });

  it("a future round_at is NOT claimable yet", async () => {
    const g = await createGroup();
    const chip = await createChip();
    await insertJob({
      group: g,
      roundAt: new Date(T0.getTime() + 60_000),
      source: "quick_blast",
      batchId: randomUUID(),
    });
    const r = await queue.reserveNext({ account_id: ACCOUNT, chip: chip as never, coveredGroups: [g] });
    expect(r).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Pillar C — INVARIANT C (per-campaign release step + dispatch gate)
// ═══════════════════════════════════════════════════════════════════════════

describe("Pillar C — releaseRound + advanceCampaignGate (interval clock)", () => {
  it("a campaign job with current_round_at NULL is NOT claimable", async () => {
    const g = await createGroup();
    const chip = await createChip();
    const camp = await createCampaign();
    await insertJob({ group: g, roundAt: new Date(T0.getTime() - 1_000), source: "campaign", batchId: camp });

    const r = await queue.reserveNext({ account_id: ACCOUNT, chip: chip as never, coveredGroups: [g] });
    expect(r).toBeNull(); // gated by INVARIANT C — no release yet.
  });

  it("a quick_blast job (no campaign) is free-pass even without any release", async () => {
    const g = await createGroup();
    const chip = await createChip();
    await insertJob({
      group: g,
      roundAt: new Date(T0.getTime() - 1_000),
      source: "quick_blast",
      batchId: randomUUID(),
    });
    const r = await queue.reserveNext({ account_id: ACCOUNT, chip: chip as never, coveredGroups: [g] });
    expect(r).not.toBeNull();
  });

  it("releaseRound advances current_round_at to round1 with the gate staying NULL; then it is claimable", async () => {
    const g = await createGroup();
    const chip = await createChip();
    const camp = await createCampaign();
    const round1 = new Date(T0.getTime() - 1_000);
    await insertJob({ group: g, roundAt: round1, source: "campaign", batchId: camp });

    const { advanced } = await queue.releaseRound(ACCOUNT);
    expect(advanced).toEqual([camp]);
    const c = await readCampaign(camp);
    expect(c!.currentRoundAt?.getTime()).toBe(round1.getTime());
    expect(c!.dispatchGateAt).toBeNull(); // gate stays null on a release.

    // now the campaign job is claimable.
    const r = await queue.reserveNext({ account_id: ACCOUNT, chip: chip as never, coveredGroups: [g] });
    expect(r).not.toBeNull();
  });

  it("advanceCampaignGate sets gate = now + intervalMs (on the current round only)", async () => {
    const g = await createGroup();
    const camp = await createCampaign({ intervalMs: 600_000 });
    const round1 = new Date(T0.getTime() - 1_000);
    await insertJob({ group: g, roundAt: round1, source: "campaign", batchId: camp });

    await queue.releaseRound(ACCOUNT); // current_round_at = round1.
    await queue.advanceCampaignGate(ACCOUNT, camp, round1);

    const c = await readCampaign(camp);
    expect(c!.dispatchGateAt?.getTime()).toBe(T0.getTime() + 600_000);
  });

  it("releaseRound BEFORE the gate elapses is a no-op; AFTER the gate it advances to round2 + resets gate NULL", async () => {
    const g = await createGroup();
    const camp = await createCampaign({ intervalMs: 600_000 });
    const round1 = new Date(T0.getTime() - 2_000);
    const round2 = new Date(T0.getTime() - 1_000);
    await insertJob({ group: g, roundAt: round1, source: "campaign", batchId: camp });
    await insertJob({ group: g, roundAt: round2, source: "campaign", batchId: camp });

    // release round1, anchor the gate (simulating an actual send).
    await queue.releaseRound(ACCOUNT);
    await queue.advanceCampaignGate(ACCOUNT, camp, round1);
    const afterAnchor = await readCampaign(camp);
    expect(afterAnchor!.currentRoundAt?.getTime()).toBe(round1.getTime());
    const gateAt = afterAnchor!.dispatchGateAt!.getTime();

    // BEFORE the gate elapses → no-op (round2 NOT released).
    setClock(new Date(gateAt - 1));
    const before = await queue.releaseRound(ACCOUNT);
    expect(before.advanced).toEqual([]);
    expect((await readCampaign(camp))!.currentRoundAt?.getTime()).toBe(round1.getTime());

    // AT/AFTER the gate → advances to round2 + resets gate NULL.
    setClock(new Date(gateAt + 1));
    const after = await queue.releaseRound(ACCOUNT);
    expect(after.advanced).toEqual([camp]);
    const c = await readCampaign(camp);
    expect(c!.currentRoundAt?.getTime()).toBe(round2.getTime());
    expect(c!.dispatchGateAt).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Pillar D — lease_id CAS on terminalize (anti-ABA)
// ═══════════════════════════════════════════════════════════════════════════

describe("Pillar D — ack lease_id CAS", () => {
  it("ack with a WRONG lease_id updates 0 rows (job stays claimed, not terminal)", async () => {
    const g = await createGroup();
    const chip = await createChip();
    const blast = randomUUID();
    const jobId = await insertJob({
      group: g,
      roundAt: new Date(T0.getTime() - 1_000),
      source: "quick_blast",
      batchId: blast,
    });

    const r = await queue.reserveNext({ account_id: ACCOUNT, chip: chip as never, coveredGroups: [g] });
    expect(r).not.toBeNull();

    // wrong lease → CAS misses → no terminal transition.
    await queue.ack(ACCOUNT, {
      type: "ack",
      job_id: jobId as JobId,
      terminal: "delivered",
      lease_id: "not-the-real-lease",
    });
    const stale = await readJob(jobId);
    expect(stale!.state).toBe("pending");
    expect(stale!.lockedBy).toBe(chip);
    expect(stale!.leaseId).toBe(r!.lease_id);

    // correct lease → closes it.
    await queue.ack(ACCOUNT, {
      type: "ack",
      job_id: jobId as JobId,
      terminal: "delivered",
      lease_id: r!.lease_id,
    });
    const closed = await readJob(jobId);
    expect(closed!.state).toBe("delivered");
    expect(closed!.lockedBy).toBeNull();
    expect(closed!.leaseId).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Catch-up-no-burst — releaseRound advances ONE round then STALLS without a send
// ═══════════════════════════════════════════════════════════════════════════

describe("catch-up-no-burst — no send → no advance past round1", () => {
  it("rounds 1..5 all due, no send → releaseRound advances to round1 once then stalls", async () => {
    const g = await createGroup();
    const camp = await createCampaign({ intervalMs: 600_000 });
    // Five due rounds: T0-5s .. T0-1s. The MIN (earliest) is round1 = T0-5s.
    const rounds = [5, 4, 3, 2, 1].map((n) => new Date(T0.getTime() - n * 1_000));
    const round1 = rounds[0]!; // T0-5s = the earliest (MIN) round.
    for (const r of rounds) {
      await insertJob({ group: g, roundAt: r, source: "campaign", batchId: camp });
    }

    // First release: gate NULL → advance allowed → current_round_at = MIN round.
    const first = await queue.releaseRound(ACCOUNT);
    expect(first.advanced).toEqual([camp]);
    expect((await readCampaign(camp))!.currentRoundAt?.getTime()).toBe(round1.getTime());

    // Subsequent releases WITHOUT a send (gate stays NULL) → stall. Never advance
    // past round1.
    for (let i = 0; i < 5; i++) {
      setClock(new Date(T0.getTime() + i * 1_000));
      const res = await queue.releaseRound(ACCOUNT);
      expect(res.advanced).toEqual([]);
      const c = await readCampaign(camp);
      expect(c!.currentRoundAt?.getTime()).toBe(round1.getTime());
      expect(c!.dispatchGateAt).toBeNull();
    }
  });
});
