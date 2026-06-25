// TZ-aware round scheduling — PURE (no DB). Encodes the product owner's example:
// window 08:00–23:00 America/Sao_Paulo, interval 10min, 15h window = 90 rounds/day,
// the 100-link example overflows into the next day.

import { describe, expect, it } from "vitest";

import {
  firstWindowOpen,
  advanceRound,
  restampRounds,
  type ScheduleWindow,
} from "./schedule.js";

const WINDOW: ScheduleWindow = { start: "08:00", end: "23:00" };
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const TZ = "America/Sao_Paulo"; // fixed UTC−3 (no DST since 2019)
const INTERVAL = 600_000; // 10 minutes

// SP is UTC−3, so a wall-clock "YYYY-MM-DDTHH:MM SP" is that same date/time at +3h UTC.
const sp = (iso: string): Date => new Date(`${iso}:00-03:00`);

describe("firstWindowOpen", () => {
  it("before the window → today's open (07:00 SP → 08:00 SP)", () => {
    const now = sp("2026-06-25T07:00"); // = 2026-06-25T10:00:00Z
    const open = firstWindowOpen(now, WINDOW, ALL_DAYS, TZ);
    expect(open.toISOString()).toBe("2026-06-25T11:00:00.000Z"); // 08:00 SP
  });

  it("already inside the window → returns now unchanged", () => {
    const now = sp("2026-06-25T14:30");
    const open = firstWindowOpen(now, WINDOW, ALL_DAYS, TZ);
    expect(open.getTime()).toBe(now.getTime());
  });

  it("after the window → next active day's open", () => {
    const now = sp("2026-06-25T23:30"); // past 23:00 end
    const open = firstWindowOpen(now, WINDOW, ALL_DAYS, TZ);
    expect(open.toISOString()).toBe("2026-06-26T11:00:00.000Z"); // next day 08:00 SP
  });

  it("at exactly the window end (23:00) is EXCLUSIVE → next day's open", () => {
    const now = sp("2026-06-25T23:00");
    const open = firstWindowOpen(now, WINDOW, ALL_DAYS, TZ);
    expect(open.toISOString()).toBe("2026-06-26T11:00:00.000Z");
  });

  it("at exactly the window start (08:00) is INCLUSIVE → now", () => {
    const now = sp("2026-06-25T08:00");
    const open = firstWindowOpen(now, WINDOW, ALL_DAYS, TZ);
    expect(open.getTime()).toBe(now.getTime());
  });

  it("a daysOfWeek that excludes a day skips it", () => {
    // 2026-06-25 is a Thursday (weekday 4). Exclude Thu+Fri → first open is Sat 27th.
    // weekdays present: Sun..Wed + Sat = [0,1,2,3,6].
    const now = sp("2026-06-25T07:00");
    const open = firstWindowOpen(now, WINDOW, [0, 1, 2, 3, 6], TZ);
    expect(open.toISOString()).toBe("2026-06-27T11:00:00.000Z"); // Sat 08:00 SP
  });
});

describe("advanceRound — walking the product owner's 100-link example", () => {
  // Anchor: round 0 = day1 08:00 SP. 15h window / 10min = 90 rounds/day
  // (rounds 0..89 fill 08:00..22:50; round 90 overflows to day2 08:00).
  const anchor = firstWindowOpen(sp("2026-06-25T07:00"), WINDOW, ALL_DAYS, TZ);

  function walk(n: number): Date {
    let r = anchor;
    for (let i = 0; i < n; i++) {
      r = advanceRound(r, INTERVAL, WINDOW, ALL_DAYS, TZ);
    }
    return r;
  }

  it("round 0 = day1 08:00 SP", () => {
    expect(anchor.toISOString()).toBe("2026-06-25T11:00:00.000Z");
  });

  it("round 89 = day1 22:50 SP (last round of day 1)", () => {
    // 89 × 10min after 08:00 = 14h50m → 22:50 SP.
    expect(walk(89).toISOString()).toBe("2026-06-26T01:50:00.000Z"); // 22:50 SP
  });

  it("round 90 = day2 08:00 SP (overflow rolls to next day's open)", () => {
    // round 89 + 10min = 23:00 SP == window end (EXCLUSIVE) → day2 08:00.
    expect(walk(90).toISOString()).toBe("2026-06-26T11:00:00.000Z"); // day2 08:00 SP
  });

  it("round 99 = day2 09:30 SP (the 100-link example overflows into day 2)", () => {
    // round 90 = day2 08:00; +9×10min = 09:30 SP.
    expect(walk(99).toISOString()).toBe("2026-06-26T12:30:00.000Z"); // 09:30 SP
  });
});

describe("advanceRound — day skipping", () => {
  it("overflowing into an inactive day jumps to the next active day", () => {
    // Active Mon..Fri only ([1..5]). A round near Friday's end overflowing rolls
    // past Sat+Sun to Monday's open.
    const weekdays = [1, 2, 3, 4, 5];
    // 2026-06-26 is a Friday. Last in-window round 22:50 SP.
    const fridayLate = sp("2026-06-26T22:50");
    const next = advanceRound(fridayLate, INTERVAL, WINDOW, weekdays, TZ);
    // +10min = 23:00 Fri == end → skip Sat(27)/Sun(28) → Mon 29th 08:00 SP.
    expect(next.toISOString()).toBe("2026-06-29T11:00:00.000Z");
  });
});

describe("restampRounds — cadence-edit re-queue", () => {
  // The re-queue helper must reproduce the SAME cursor walk as reserveRound:
  // round 0 = firstWindowOpen(now); round R = advanceRound from the prev round.
  it("re-stamps N rounds matching the firstWindowOpen/advanceRound walk", () => {
    const now = sp("2026-06-25T07:00"); // before the window → first open = 08:00 SP
    const { availableAt, nextCursor } = restampRounds(3, now, INTERVAL, WINDOW, ALL_DAYS, TZ);

    expect(availableAt.map((d) => d.toISOString())).toEqual([
      "2026-06-25T11:00:00.000Z", // 08:00 SP
      "2026-06-25T11:10:00.000Z", // 08:10 SP
      "2026-06-25T11:20:00.000Z", // 08:20 SP
    ]);
    // cursor continues AFTER the last round → 08:30 SP.
    expect(nextCursor!.toISOString()).toBe("2026-06-25T11:30:00.000Z");
  });

  it("zero rounds → empty schedule, null cursor", () => {
    const now = sp("2026-06-25T07:00");
    const { availableAt, nextCursor } = restampRounds(0, now, INTERVAL, WINDOW, ALL_DAYS, TZ);
    expect(availableAt).toEqual([]);
    expect(nextCursor).toBeNull();
  });

  it("rounds overflowing the window roll into the next active day", () => {
    // now well inside the day; only 1 round fits before 23:00 if we start near end.
    const now = sp("2026-06-25T22:55"); // after a round, next overflows
    const { availableAt } = restampRounds(2, now, INTERVAL, WINDOW, ALL_DAYS, TZ);
    // round 0 = 22:55 (inside window) ; round 1 = +10min = 23:05 > end → next day 08:00.
    expect(availableAt[0]!.toISOString()).toBe("2026-06-26T01:55:00.000Z"); // 22:55 SP
    expect(availableAt[1]!.toISOString()).toBe("2026-06-26T11:00:00.000Z"); // day2 08:00 SP
  });
});
