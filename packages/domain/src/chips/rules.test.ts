// Pure chip rules (from @divulga/contracts), tested from the domain package — same
// home as the coupons/variables pure-rule tests.

import { describe, expect, it } from "vitest";

import { seedEffectiveLimit, warmupRampState } from "@divulga/contracts";

describe("seedEffectiveLimit", () => {
  it("a new chip starts the day at its configured daily limit", () => {
    expect(seedEffectiveLimit(300)).toBe(300);
    expect(seedEffectiveLimit(0)).toBe(0);
  });
});

describe("warmupRampState", () => {
  it("warmup ON → still warming", () => {
    expect(warmupRampState(true)).toBe("warming");
  });
  it("warmup OFF → already warmed", () => {
    expect(warmupRampState(false)).toBe("warmed");
  });
});
