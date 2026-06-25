// Warmup ramp — pure limit curve + days elapsed (no DB).

import { describe, expect, it } from "vitest";

import { warmupCurve, daysElapsed, RAMP_DAYS } from "./ramp.js";
import { dayInTz } from "./balance.js";

describe("warmupCurve", () => {
  it("day 0 starts from a fraction of the target (never 0)", () => {
    // target 200, day 0 → ceil(200/7) = 29.
    expect(warmupCurve(0, 200)).toBe(29);
    expect(warmupCurve(0, 200)).toBeGreaterThanOrEqual(1);
  });

  it("is monotonically non-decreasing across the ramp", () => {
    const serie = Array.from({ length: RAMP_DAYS + 1 }, (_, d) => warmupCurve(d, 200));
    for (let i = 1; i < serie.length; i++) {
      expect(serie[i]!).toBeGreaterThanOrEqual(serie[i - 1]!);
    }
  });

  it("reaches the full target on day RAMP_DAYS and beyond", () => {
    expect(warmupCurve(RAMP_DAYS, 200)).toBe(200);
    expect(warmupCurve(RAMP_DAYS + 5, 200)).toBe(200);
  });

  it("never exceeds the target", () => {
    for (let d = 0; d <= RAMP_DAYS + 2; d++) {
      expect(warmupCurve(d, 200)).toBeLessThanOrEqual(200);
    }
  });

  it("target <= 0 → limit 0 (no sends)", () => {
    expect(warmupCurve(0, 0)).toBe(0);
    expect(warmupCurve(3, -10)).toBe(0);
  });

  it("negative days (clock moved back) treated as day 0", () => {
    expect(warmupCurve(-2, 200)).toBe(warmupCurve(0, 200));
  });

  it("with target>0 the limit is always ≥1", () => {
    // target 1: ceil(1*1/7)=1 already on day 0.
    expect(warmupCurve(0, 1)).toBe(1);
  });
});

describe("daysElapsed", () => {
  const TZ = "America/Sao_Paulo";

  it("same calendar day → 0", () => {
    const start = new Date("2026-06-21T03:00:00.000Z"); // 00h BRT
    const now = new Date("2026-06-21T23:00:00.000Z"); // 20h BRT, same day
    expect(daysElapsed(start, now, TZ)).toBe(0);
  });

  it("counts by CALENDAR day in the timezone (1 rollover = 1 day)", () => {
    const ini = new Date("2026-06-21T12:00:00.000Z"); // 09h BRT day 21
    const dep = new Date("2026-06-22T12:00:00.000Z"); // 09h BRT day 22
    expect(daysElapsed(ini, dep, TZ)).toBe(1);
  });

  it("7 calendar days → RAMP_DAYS (warmed up)", () => {
    const ini = new Date("2026-06-01T12:00:00.000Z");
    const dep = new Date("2026-06-08T12:00:00.000Z");
    expect(daysElapsed(ini, dep, TZ)).toBe(7);
  });

  it("clock moved back → 0 (defensive)", () => {
    const ini = new Date("2026-06-10T12:00:00.000Z");
    const dep = new Date("2026-06-05T12:00:00.000Z");
    expect(daysElapsed(ini, dep, TZ)).toBe(0);
  });
});

describe("dayInTz — day rollover detection (basis of the daily reset)", () => {
  const TZ = "America/Sao_Paulo";

  it("same civil date → same day (reset no-op)", () => {
    const a = dayInTz(new Date("2026-06-21T03:00:00.000Z"), TZ); // 00h BRT
    const b = dayInTz(new Date("2026-06-21T23:59:00.000Z"), TZ); // 20:59 BRT
    expect(a.toISOString()).toBe(b.toISOString());
  });

  it("crossing midnight in the TIMEZONE rolls the day (reset trigger)", () => {
    // 02:30Z = 23:30 BRT on day 21; 03:30Z = 00:30 BRT on day 22.
    const antes = dayInTz(new Date("2026-06-22T02:30:00.000Z"), TZ);
    const depois = dayInTz(new Date("2026-06-22T03:30:00.000Z"), TZ);
    expect(antes.toISOString()).not.toBe(depois.toISOString());
    expect(depois.toISOString().slice(0, 10)).toBe("2026-06-22");
  });
});
