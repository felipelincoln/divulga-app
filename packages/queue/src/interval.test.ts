// C4 — interval_sec computation per rate_key (PURE predicate mirroring the SQL
// clause of tickGating).

import { describe, expect, it } from "vitest";

import { intervalReleased } from "./queue.js";

const T = (ms: number) => new Date(ms);

describe("intervalReleased — enforce interval_sec per rate_key", () => {
  it("never released (null) → releases", () => {
    expect(intervalReleased(null, 60, T(1_000_000))).toBe(true);
    expect(intervalReleased(undefined, 60, T(1_000_000))).toBe(true);
  });

  it("within the interval since the last release → does NOT release", () => {
    // last at 1000s, interval 60s, now 1030s → still inside.
    expect(intervalReleased(T(1_000_000), 60, T(1_030_000))).toBe(false);
  });

  it("exactly at the boundary (last + interval == now) → releases", () => {
    expect(intervalReleased(T(1_000_000), 60, T(1_060_000))).toBe(true);
  });

  it("after the interval → releases", () => {
    expect(intervalReleased(T(1_000_000), 60, T(1_120_000))).toBe(true);
  });

  it("interval 0 (quick blast) → always releases after the last one", () => {
    expect(intervalReleased(T(1_000_000), 0, T(1_000_000))).toBe(true);
    expect(intervalReleased(T(1_000_000), 0, T(1_000_001))).toBe(true);
  });
});
