// Assigner — PURE core of the least-loaded/stable greedy (no DB). DESIGN §7.
// Only the PRIMARY assignment is pure; failover (any eligible participant covers a
// downed primary) is a runtime DB query (Assigner.chipLanes), tested separately.

import { describe, expect, it } from "vitest";

import { plan } from "./assigner.js";

describe("plan (least-loaded, forced, stable)", () => {
  it("group with a single candidate is FORCED to it", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPrimary: null, pinned: null, candidates: ["c1"] },
    ]);
    expect(r).toEqual([{ groupId: "g1", primary: "c1" }]);
  });

  it("balances by load (volume): each chip gets one of the two heavy groups", () => {
    const r = plan([
      { groupId: "g1", volume: 100, currentPrimary: null, pinned: null, candidates: ["c1", "c2"] },
      { groupId: "g2", volume: 100, currentPrimary: null, pinned: null, candidates: ["c1", "c2"] },
    ]);
    const primary = r.map((x) => x.primary);
    expect(new Set(primary)).toEqual(new Set(["c1", "c2"]));
  });

  it("forced first shifts the least-loaded of the rest", () => {
    // g1 forced to c1 (load 100). g2 free between c1/c2 → goes to c2 (less load).
    const r = plan([
      { groupId: "g1", volume: 100, currentPrimary: null, pinned: null, candidates: ["c1"] },
      { groupId: "g2", volume: 10, currentPrimary: null, pinned: null, candidates: ["c1", "c2"] },
    ]);
    const g2 = r.find((x) => x.groupId === "g2")!;
    expect(g2.primary).toBe("c2");
  });

  it("load tie → keeps the CURRENT assignment (stability)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPrimary: "c2", pinned: null, candidates: ["c1", "c2"] },
    ]);
    expect(r[0]!.primary).toBe("c2");
  });

  it("picks a single primary among several candidates (no designated fallback)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPrimary: null, pinned: null, candidates: ["c1", "c2", "c3"] },
    ]);
    expect(["c1", "c2", "c3"]).toContain(r[0]!.primary);
    // the result carries ONLY the primary — fallback is no longer a stored chip.
    expect(r[0]).not.toHaveProperty("fallback");
  });

  it("no candidates → primary null (discovered group without a chip)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPrimary: null, pinned: null, candidates: [] },
    ]);
    expect(r).toEqual([{ groupId: "g1", primary: null }]);
  });

  it("HARD PIN forces the primary even when another chip is less loaded", () => {
    // c1 is heavily loaded by g0; without a pin g1 would go to c2 (least-loaded).
    // The pin to c1 overrides the greedy.
    const r = plan([
      { groupId: "g0", volume: 100, currentPrimary: null, pinned: null, candidates: ["c1"] },
      { groupId: "g1", volume: 10, currentPrimary: null, pinned: "c1", candidates: ["c1", "c2"] },
    ]);
    expect(r.find((x) => x.groupId === "g1")!.primary).toBe("c1");
  });

  it("a pin to a NON-eligible chip is ignored (falls back to greedy)", () => {
    // c9 is pinned but not a candidate (e.g. it left/was disabled) → greedy picks c1.
    const r = plan([
      { groupId: "g1", volume: 10, currentPrimary: null, pinned: "c9", candidates: ["c1"] },
    ]);
    expect(r[0]!.primary).toBe("c1");
  });
});
