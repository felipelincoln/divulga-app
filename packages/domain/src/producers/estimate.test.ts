// FATIA 7 — estimateDelivery PURE projection (no DB, no mocks, no server).
//
// estimate.ts mirrors the GCRA gate's cadence (queue.reserveNext PASSO 1: advance
// TAT = GREATEST(now, tat) + interval, held inside the window/active-days in the
// account tz) to project WHEN the next N rounds open. These tests pin that model:
// fixed `now`, fixed tz (America/Sao_Paulo, a clean UTC−3 with no DST since 2019),
// plus a DST oracle reused from schedule-dst.test.ts (America/New_York).
//
// SP wall-clock convention: "YYYY-MM-DDTHH:MM SP" == that instant at +3h UTC, so we
// build dates as `${iso}:00-03:00` and assert on toISOString() (UTC).

import { describe, expect, it } from "vitest";

import { estimateDelivery } from "./estimate.js";
import { type ScheduleWindow } from "./schedule.js";

const TZ = "America/Sao_Paulo";
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WINDOW: ScheduleWindow = { start: "08:00", end: "18:00" };

// Wall-clock "YYYY-MM-DDTHH:MM" in SP → the UTC Date.
const sp = (iso: string): Date => new Date(`${iso}:00-03:00`);
const MIN = 60_000;
const HOUR = 60 * MIN;

// Non-null element accessor — estimateDelivery returns `Date[] | null`; under
// noUncheckedIndexedAccess an index is `Date | undefined`, so assert presence here
// (a missing element fails the test loudly instead of a confusing TS error).
const at = (out: Date[] | null, i: number): Date => {
  if (out === null) throw new Error("expected a non-null estimate list");
  const d = out[i];
  if (d === undefined) throw new Error(`expected an estimate at index ${i}`);
  return d;
};

describe("estimateDelivery — degenerate n", () => {
  it("n <= 0 → empty list (not null)", () => {
    expect(estimateDelivery(0, sp("2026-06-25T10:00"), null, WINDOW, ALL_DAYS, 5 * MIN, TZ)).toEqual([]);
    expect(estimateDelivery(-3, sp("2026-06-25T10:00"), null, WINDOW, ALL_DAYS, 5 * MIN, TZ)).toEqual([]);
  });
});

describe("estimateDelivery — first round (n=0 element) anchoring", () => {
  it("entrega(round 0) = next window OPEN when now is OUTSIDE (before) the window", () => {
    // Thu 06:00 SP, before 08:00 open. No TAT yet (no send).
    const now = sp("2026-06-25T06:00");
    const out = estimateDelivery(1, now, null, WINDOW, ALL_DAYS, 5 * MIN, TZ);
    expect(out).not.toBeNull();
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T08:00").toISOString(), // today's open
    ]);
  });

  it("entrega(round 0) = next window OPEN when now is OUTSIDE (after) the window", () => {
    // Thu 19:00 SP, past the 18:00 end → tomorrow (Fri) 08:00 open.
    const now = sp("2026-06-25T19:00");
    const out = estimateDelivery(1, now, null, WINDOW, ALL_DAYS, 5 * MIN, TZ);
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-26T08:00").toISOString(),
    ]);
  });

  it("entrega(round 0) = now itself when already INSIDE the window (no TAT)", () => {
    const now = sp("2026-06-25T10:00");
    const out = estimateDelivery(1, now, null, WINDOW, ALL_DAYS, 5 * MIN, TZ);
    expect(at(out, 0).getTime()).toBe(now.getTime());
  });

  it("a future TAT (nextAllowedAt) overrides now as the anchor (max(now, tat))", () => {
    const now = sp("2026-06-25T10:00");
    const tat = sp("2026-06-25T11:30"); // gate not yet open until 11:30
    const out = estimateDelivery(1, now, tat, WINDOW, ALL_DAYS, 5 * MIN, TZ);
    expect(at(out, 0).getTime()).toBe(tat.getTime());
  });

  it("a PAST TAT is ignored (catch-up anchors at now, no stale slot)", () => {
    const now = sp("2026-06-25T10:00");
    const staleTat = sp("2026-06-25T09:00"); // an hour stale
    const out = estimateDelivery(1, now, staleTat, WINDOW, ALL_DAYS, 5 * MIN, TZ);
    // max(now, tat) = now → the round opens at now, NOT at the stale 09:00.
    expect(at(out, 0).getTime()).toBe(now.getTime());
  });
});

describe("estimateDelivery — in-window spacing by intervalMs", () => {
  it("entrega(n) spaced by intervalMs while inside the window", () => {
    const now = sp("2026-06-25T10:00"); // inside 08:00–18:00
    const out = estimateDelivery(4, now, null, WINDOW, ALL_DAYS, 5 * MIN, TZ);
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T10:00").toISOString(),
      sp("2026-06-25T10:05").toISOString(),
      sp("2026-06-25T10:10").toISOString(),
      sp("2026-06-25T10:15").toISOString(),
    ]);
  });

  it("spacing honors an arbitrary interval (37min)", () => {
    const now = sp("2026-06-25T08:00"); // exactly at open (inclusive)
    const out = estimateDelivery(3, now, null, WINDOW, ALL_DAYS, 37 * MIN, TZ);
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T08:00").toISOString(),
      sp("2026-06-25T08:37").toISOString(),
      sp("2026-06-25T09:14").toISOString(),
    ]);
  });
});

describe("estimateDelivery — roll-over crossing window.end", () => {
  it("mid-sequence crossing window.end rolls the NEXT round to the next day's open", () => {
    // Start at 17:50 SP, interval 1h, window …18:00.
    //  round0 = 17:50  (in window)
    //  +1h → 18:50 (past 18:00 end) → clamp to next day (Fri) 08:00
    //  +1h → 09:00 (in window)
    const now = sp("2026-06-25T17:50");
    const out = estimateDelivery(3, now, null, WINDOW, ALL_DAYS, HOUR, TZ);
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T17:50").toISOString(),
      sp("2026-06-26T08:00").toISOString(), // rolled to next day's open
      sp("2026-06-26T09:00").toISOString(),
    ]);
  });

  it("last-send-near-close: 17:59 + 5min, window …18:00 → next day's open, NOT 18:04", () => {
    // round0 = 17:59 (in window); +5min → 18:04 (past 18:00) → next day 08:00.
    const now = sp("2026-06-25T17:59");
    const out = estimateDelivery(2, now, null, WINDOW, ALL_DAYS, 5 * MIN, TZ);
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T17:59").toISOString(),
      sp("2026-06-26T08:00").toISOString(), // the gate would NOT fire at 18:04
    ]);
    // explicit negative: it is not 18:04.
    expect(at(out, 1).toISOString()).not.toBe(sp("2026-06-25T18:04").toISOString());
  });

  it("day flip: a 22:00-end window rolls into the next active day's 08:00", () => {
    const lateWindow: ScheduleWindow = { start: "08:00", end: "22:00" };
    // round0 at 21:30, +1h → 22:30 (past 22:00) → next day (Fri) 08:00.
    const now = sp("2026-06-25T21:30");
    const out = estimateDelivery(2, now, null, lateWindow, ALL_DAYS, HOUR, TZ);
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T21:30").toISOString(),
      sp("2026-06-26T08:00").toISOString(),
    ]);
  });

  it("roll-over skips an INACTIVE weekday to the next active day's open", () => {
    // Active: Mon..Fri only (exclude Sat=6, Sun=0).
    const weekdays = [1, 2, 3, 4, 5];
    // Fri 17:59 SP, +5min → past 18:00 → Sat (inactive) → Sun (inactive) → Mon 08:00.
    const now = sp("2026-06-26T17:59"); // Friday
    const out = estimateDelivery(2, now, null, WINDOW, weekdays, 5 * MIN, TZ);
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-26T17:59").toISOString(),
      sp("2026-06-29T08:00").toISOString(), // Monday open (skipped Sat+Sun)
    ]);
  });
});

describe("estimateDelivery — unreachable schedule → null", () => {
  it("start >= end (inverted/empty window) → null", () => {
    const bad: ScheduleWindow = { start: "18:00", end: "08:00" };
    expect(estimateDelivery(2, sp("2026-06-25T10:00"), null, bad, ALL_DAYS, 5 * MIN, TZ)).toBeNull();
  });

  it("start == end → null", () => {
    const bad: ScheduleWindow = { start: "12:00", end: "12:00" };
    expect(estimateDelivery(2, sp("2026-06-25T10:00"), null, bad, ALL_DAYS, 5 * MIN, TZ)).toBeNull();
  });

  it("interval longer than the window length → null", () => {
    // window 08:00–18:00 = 10h; interval 11h can't follow inside the window.
    expect(estimateDelivery(2, sp("2026-06-25T10:00"), null, WINDOW, ALL_DAYS, 11 * HOUR, TZ)).toBeNull();
  });

  it("non-positive interval → null", () => {
    expect(estimateDelivery(2, sp("2026-06-25T10:00"), null, WINDOW, ALL_DAYS, 0, TZ)).toBeNull();
    expect(estimateDelivery(2, sp("2026-06-25T10:00"), null, WINDOW, ALL_DAYS, -5 * MIN, TZ)).toBeNull();
  });

  it("weekDays whose every value is out of 0..6 → null (no reachable day)", () => {
    expect(estimateDelivery(2, sp("2026-06-25T10:00"), null, WINDOW, [9, 13], 5 * MIN, TZ)).toBeNull();
  });

  it("interval exactly equal to the window length is reachable (boundary, not null)", () => {
    // window 08:00–18:00 = 10h; interval == 10h → round0 only fits, round1 rolls over.
    const now = sp("2026-06-25T08:00");
    const out = estimateDelivery(2, now, null, WINDOW, ALL_DAYS, 10 * HOUR, TZ);
    expect(out).not.toBeNull();
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T08:00").toISOString(),
      // +10h → 18:00 (== end, EXCLUSIVE) → next day's 08:00.
      sp("2026-06-26T08:00").toISOString(),
    ]);
  });
});

describe("estimateDelivery — empty weekDays = all days", () => {
  it("an empty weekDays set is treated as every day (reachable)", () => {
    const now = sp("2026-06-25T17:59"); // Thursday
    const out = estimateDelivery(2, now, null, WINDOW, [], 5 * MIN, TZ);
    expect(out).not.toBeNull();
    expect(out!.map((d) => d.toISOString())).toEqual([
      sp("2026-06-25T17:59").toISOString(),
      sp("2026-06-26T08:00").toISOString(), // Friday is active (all days)
    ]);
  });
});

describe("estimateDelivery — DST (America/New_York), oracle reused from schedule-dst.test.ts", () => {
  const NY = "America/New_York";
  // Reads back the local wall-clock "HH:MM" that tz shows for an instant (same
  // helper shape as schedule-dst.test.ts).
  const readLocalHHMM = (instant: Date, tz: string): string => {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(instant);
    const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
    let hour = Number(get("hour"));
    if (hour === 24) hour = 0;
    return `${String(hour).padStart(2, "0")}:${get("minute")}`;
  };

  it("spring-forward day: round 0 lands at the local window open 08:00 (offset corrected)", () => {
    // 2026-03-08 is the NY spring-forward day. now before 08:00 local.
    const window: ScheduleWindow = { start: "08:00", end: "23:00" };
    const now = new Date("2026-03-08T06:00:00Z"); // 01:00 EST
    const out = estimateDelivery(1, now, null, window, ALL_DAYS, 5 * 60_000, NY);
    expect(out).not.toBeNull();
    expect(readLocalHHMM(at(out, 0), NY)).toBe("08:00");
    // 08:00 EDT == 12:00 UTC (matches schedule-dst.test.ts oracle).
    expect(at(out, 0).toISOString()).toBe("2026-03-08T12:00:00.000Z");
  });

  it("rounds spaced by interval keep the right WALL time across the spring-forward window", () => {
    const window: ScheduleWindow = { start: "08:00", end: "23:00" };
    const now = new Date("2026-03-08T06:00:00Z"); // before 08:00 local, DST day
    const out = estimateDelivery(2, now, null, window, ALL_DAYS, 60 * 60_000, NY);
    // round0 = 08:00 local, round1 = 09:00 local (both post-transition, −04:00).
    expect(readLocalHHMM(at(out, 0), NY)).toBe("08:00");
    expect(readLocalHHMM(at(out, 1), NY)).toBe("09:00");
    expect(at(out, 1).toISOString()).toBe("2026-03-08T13:00:00.000Z"); // 09:00 EDT
  });
});

describe("estimateDelivery — NULL window (24/7)", () => {
  it("active day → round 0 is the anchor itself, seconds preserved (no roll)", () => {
    // Mon 2026-06-22 10:00:30 SP, Mondays active → fires now, unchanged.
    const now = new Date("2026-06-22T10:00:30-03:00");
    const out = estimateDelivery(1, now, null, null, [1], 5 * MIN, TZ);
    expect(at(out, 0).toISOString()).toBe("2026-06-22T13:00:30.000Z");
  });

  it("rolls past inactive weekdays to the next active day's clean 00:00 (seconds zeroed)", () => {
    // Tue 2026-06-23 23:30:45 SP, only Mondays active → next Monday is Jun 29.
    // The roll must land on 00:00:00 local (2026-06-29T03:00Z), NOT 00:00:45.
    const now = new Date("2026-06-23T23:30:45-03:00");
    const out = estimateDelivery(1, now, null, null, [1], 5 * MIN, TZ);
    expect(at(out, 0).toISOString()).toBe("2026-06-29T03:00:00.000Z");
  });

  it("roll across a spring-forward day lands on the next active day's local 00:00 (DST-correct)", () => {
    // Sat 2026-03-07 23:30 EST, only Mondays active. The roll crosses the
    // 2026-03-08 NY spring-forward; it must land on Mon 2026-03-09 00:00 EDT
    // (04:00Z) — a fixed-24h ms add would overshoot to 01:00 local.
    const NY = "America/New_York";
    const now = new Date("2026-03-08T04:30:00Z"); // Sat 23:30 EST
    const out = estimateDelivery(1, now, null, null, [1], 5 * MIN, NY);
    expect(at(out, 0).toISOString()).toBe("2026-03-09T04:00:00.000Z");
  });

  it("empty weekDays = always active → no roll, just interval spacing", () => {
    const now = new Date("2026-06-23T23:30:00-03:00");
    const out = estimateDelivery(2, now, null, null, [], 30 * MIN, TZ);
    expect(at(out, 0).toISOString()).toBe("2026-06-24T02:30:00.000Z");
    expect(at(out, 1).toISOString()).toBe("2026-06-24T03:00:00.000Z");
  });
});
