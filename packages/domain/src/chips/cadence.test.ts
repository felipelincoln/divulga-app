// Cadence — floor + jitter, no busy-wait (no DB). DESIGN §6.

import { describe, expect, it } from "vitest";

import type { ChipId } from "@divulga/queue";

import { Cadence, floorMs } from "./cadence.js";

const CHIP = "chip-1" as ChipId;

describe("floorMs", () => {
  it("dilutes the effective limit over the window: 24h / 200 ≈ 432s", () => {
    expect(floorMs({ activeWindowHours: 24, effectiveDayLimit: 200 })).toBe(432_000);
  });

  it("smaller window → larger floor (same limit)", () => {
    const day = floorMs({ activeWindowHours: 24, effectiveDayLimit: 100 });
    const half = floorMs({ activeWindowHours: 12, effectiveDayLimit: 100 });
    expect(half).toBeLessThan(day);
  });

  it("limit 0 → floor = entire window (does not send)", () => {
    expect(floorMs({ activeWindowHours: 24, effectiveDayLimit: 0 })).toBe(24 * 3600 * 1000);
  });
});

describe("Cadence", () => {
  it("uses the effective limit (not the remaining balance) for the floor", () => {
    const c = new Cadence(() => 0);
    c.configure(CHIP, { activeWindowHours: 24, effectiveDayLimit: 200, jitterMinMs: 0, jitterMaxMs: 0 });
    expect(c.floorMs(CHIP)).toBe(432_000);
  });

  it("registerSend schedules next = now + INTERVAL (jitter), without the window/limit floor", () => {
    const c = new Cadence(() => 0); // rng=0 → interval = jitterMin
    c.configure(CHIP, { activeWindowHours: 24, effectiveDayLimit: 200, jitterMinMs: 5000, jitterMaxMs: 15000 });
    const t0 = new Date("2026-06-23T12:00:00.000Z");
    c.registerSend(CHIP, t0);
    // wait = interval (jitterMin), NOT 24h/200 anymore. The day's volume is the balance's.
    expect(c.waitMs(CHIP, t0)).toBe(5000);
    // after the interval, released.
    const t1 = new Date(t0.getTime() + 6000);
    expect(c.waitMs(CHIP, t1)).toBeLessThanOrEqual(0);
  });

  it("interval = randomized jitter (rng=1 → jitterMax)", () => {
    const c = new Cadence(() => 1);
    c.configure(CHIP, { activeWindowHours: 24, effectiveDayLimit: 200, jitterMinMs: 5000, jitterMaxMs: 15000 });
    const t0 = new Date(0);
    c.registerSend(CHIP, t0);
    expect(c.nextSendAllowedAt(CHIP)).toBe(15000);
  });

  it("no registered send → released (wait <= 0)", () => {
    const c = new Cadence(() => 0);
    expect(c.waitMs(CHIP, new Date())).toBeLessThanOrEqual(0);
  });
});
