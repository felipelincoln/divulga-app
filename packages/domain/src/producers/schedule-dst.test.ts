// DST CORRECTNESS — `localWallToUtc` (via firstWindowOpen) must build the right
// UTC instant for a wall-clock time across a DST transition in a DST zone. The
// product's audience is US devs who'd plausibly set `America/New_York`; the older
// single-correction-pass logic was off-by-one across spring-forward (asking for
// local 03:30 on 2026-03-08 yielded an instant reading back as 04:30). São Paulo
// (no DST since 2019) is exercised in schedule.test.ts and is unaffected.

import { describe, expect, it } from "vitest";

import {
  firstWindowOpen,
  type ScheduleWindow,
} from "./schedule.js";

const NY = "America/New_York";
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

// Reads back the local wall-clock "HH:MM" that `tz` shows for an instant.
function readLocalHHMM(instant: Date, tz: string): string {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(instant);
  const get = (t: string): string =>
    parts.find((p) => p.type === t)?.value ?? "";
  let hour = Number(get("hour"));
  if (hour === 24) hour = 0;
  return `${String(hour).padStart(2, "0")}:${get("minute")}`;
}

describe("localWallToUtc — DST spring-forward (America/New_York 2026-03-08)", () => {
  it("local 03:30 reads back as 03:30, NOT 04:30 (the off-by-one bug)", () => {
    // Window start at 03:30; `now` before it on the spring-forward day → the
    // returned open IS local 03:30 in NY.
    const window: ScheduleWindow = { start: "03:30", end: "23:00" };
    const now = new Date("2026-03-08T07:00:00Z"); // 02:00 EST, before 03:30
    const open = firstWindowOpen(now, window, ALL_DAYS, NY);
    expect(readLocalHHMM(open, NY)).toBe("03:30");
    // 03:30 EDT == 07:30 UTC (post-transition offset −04:00).
    expect(open.toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });

  it("a normal 08:00 window start that day is correct", () => {
    const window: ScheduleWindow = { start: "08:00", end: "23:00" };
    const now = new Date("2026-03-08T06:00:00Z"); // 01:00 EST, before 08:00
    const open = firstWindowOpen(now, window, ALL_DAYS, NY);
    expect(readLocalHHMM(open, NY)).toBe("08:00");
    // 08:00 EDT == 12:00 UTC.
    expect(open.toISOString()).toBe("2026-03-08T12:00:00.000Z");
  });
});

describe("localWallToUtc — DST fall-back (America/New_York 2026-11-01)", () => {
  it("an 08:00 window start that day is correct", () => {
    const window: ScheduleWindow = { start: "08:00", end: "23:00" };
    const now = new Date("2026-11-01T04:00:00Z"); // before 08:00 local
    const open = firstWindowOpen(now, window, ALL_DAYS, NY);
    expect(readLocalHHMM(open, NY)).toBe("08:00");
    // 08:00 EST == 13:00 UTC (post-fall-back offset −05:00).
    expect(open.toISOString()).toBe("2026-11-01T13:00:00.000Z");
  });
});
