// CADENCE REDESIGN — round-due promotion boundary (PURE predicate mirroring the
// SQL clause of the redesigned `tickGating`: `available_at <= now`).
//
// The per-rate_key interval gate is GONE: the interval is folded into each round's
// `available_at` upstream (the domain computes it from the campaign cursor, anchored
// to window_open + R×interval — see @divulga/domain producers/schedule.test.ts for
// the TZ-aware round walk). Here we verify the queue's promotion semantics: a round
// is due exactly when its `available_at <= now`, and ALL group-jobs of a round share
// ONE `available_at`, so the whole round flips together.

import { describe, expect, it } from "vitest";

import { roundDue } from "./queue.js";

const T = (ms: number) => new Date(ms);

describe("roundDue — promote when available_at <= now", () => {
  it("no hold (null/undefined available_at) → due", () => {
    expect(roundDue(null, T(1_000_000))).toBe(true);
    expect(roundDue(undefined, T(1_000_000))).toBe(true);
  });

  it("scheduled in the future → NOT due (the round still holds the window)", () => {
    // round scheduled at 1060s, now 1030s → held.
    expect(roundDue(T(1_060_000), T(1_030_000))).toBe(false);
  });

  it("exactly at the scheduled instant (available_at == now) → due", () => {
    expect(roundDue(T(1_060_000), T(1_060_000))).toBe(true);
  });

  it("scheduled in the past → due", () => {
    expect(roundDue(T(1_000_000), T(1_120_000))).toBe(true);
  });
});

describe("round model — a whole round shares one available_at and flips together", () => {
  // One inbound link = one round blasted to N output groups; the domain stamps the
  // SAME `available_at` on all N group-jobs. So the promotion decision is per-round,
  // not per-job: at a given `now`, either all N are due or none are.
  const roundAt = T(2_000_000); // the round's scheduled instant.
  const groupJobs = ["g1", "g2", "g3"].map((g) => ({ group: g, availableAt: roundAt }));

  it("before the round is due → the ENTIRE round holds (0 promoted)", () => {
    const now = T(1_999_999);
    const due = groupJobs.filter((j) => roundDue(j.availableAt, now));
    expect(due).toHaveLength(0);
  });

  it("at/after the round's instant → the ENTIRE round promotes together (all N)", () => {
    const now = T(2_000_000);
    const due = groupJobs.filter((j) => roundDue(j.availableAt, now));
    expect(due.map((j) => j.group)).toEqual(["g1", "g2", "g3"]);
  });

  it("two rounds spaced by the interval promote independently as each comes due", () => {
    const intervalMs = 600_000; // 10min, as folded into the cursor by the domain.
    const round0 = T(3_000_000);
    const round1 = T(round0.getTime() + intervalMs); // next round, one interval later.
    // now sits between the two rounds → round0 due, round1 still held.
    const now = T(round0.getTime() + 1);
    expect(roundDue(round0, now)).toBe(true);
    expect(roundDue(round1, now)).toBe(false);
  });
});
