// TZ-aware window scheduling — PURE (no DB). window 08:00–23:00 America/Sao_Paulo.
//
// NOTE (gcra-gate): advanceRound/restampRounds were removed — the per-round cadence
// cursor is gone; the GCRA gate (queue.reserveNext) owns the interval at claim time,
// and estimate.ts projects the schedule (see estimate.test.ts, FATIA 7). What
// remains here is firstWindowOpen, still used by the gate + estimate.

import { describe, expect, it } from "vitest";

import { firstWindowOpen, type ScheduleWindow } from "./schedule.js";

const WINDOW: ScheduleWindow = { start: "08:00", end: "23:00" };
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const TZ = "America/Sao_Paulo"; // fixed UTC−3 (no DST since 2019)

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
