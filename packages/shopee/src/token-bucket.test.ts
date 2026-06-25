// Central-key token bucket — caps global RPS and per-account ceiling.

import { describe, expect, it } from "vitest";

import { TokenBucket } from "./token-bucket.js";

describe("TokenBucket", () => {
  it("limits the global burst (capacity) and then degrades", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 3, globalRefillPerSec: 0, perAccountCapacity: 100, perAccountRefillPerSec: 0 },
      () => t,
    );
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(false); // global exceeded
  });

  it("per-account ceiling prevents monopoly even with global slack", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 100, globalRefillPerSec: 0, perAccountCapacity: 2, perAccountRefillPerSec: 0 },
      () => t,
    );
    expect(tb.tryConsume("abusiva")).toBe(true);
    expect(tb.tryConsume("abusiva")).toBe(true);
    expect(tb.tryConsume("abusiva")).toBe(false); // account ceiling
    // the other account still has quota (the global has slack).
    expect(tb.tryConsume("outra")).toBe(true);
  });

  it("refills over time (refill per second)", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 1, globalRefillPerSec: 1, perAccountCapacity: 100, perAccountRefillPerSec: 100 },
      () => t,
    );
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(false);
    t = 1000; // +1s → +1 global token
    expect(tb.tryConsume("a")).toBe(true);
  });

  it("does not accumulate above capacity", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 2, globalRefillPerSec: 10, perAccountCapacity: 100, perAccountRefillPerSec: 100 },
      () => t,
    );
    t = 100_000; // lots of time → saturates at capacity (2), no further
    expect(tb.globalAvailable()).toBe(2);
  });
});
