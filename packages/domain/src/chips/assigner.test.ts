// Assigner — PURE core of the least-loaded/stable greedy (no DB). DESIGN §7.

import { describe, expect, it } from "vitest";

import { plan } from "./assigner.js";

describe("plan (least-loaded, forced, stable)", () => {
  it("group with a single candidate is FORCED to it (no fallback)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: null, candidates: ["c1"] },
    ]);
    expect(r).toEqual([{ groupId: "g1", preferred: "c1", fallback: null }]);
  });

  it("balances by load (volume): each chip gets one of the two heavy groups", () => {
    const r = plan([
      { groupId: "g1", volume: 100, currentPreferred: null, candidates: ["c1", "c2"] },
      { groupId: "g2", volume: 100, currentPreferred: null, candidates: ["c1", "c2"] },
    ]);
    const preferred = r.map((x) => x.preferred);
    expect(new Set(preferred)).toEqual(new Set(["c1", "c2"]));
  });

  it("forced first shifts the least-loaded of the rest", () => {
    // g1 forced to c1 (load 100). g2 free between c1/c2 → goes to c2 (less load).
    const r = plan([
      { groupId: "g1", volume: 100, currentPreferred: null, candidates: ["c1"] },
      { groupId: "g2", volume: 10, currentPreferred: null, candidates: ["c1", "c2"] },
    ]);
    const g2 = r.find((x) => x.groupId === "g2")!;
    expect(g2.preferred).toBe("c2");
  });

  it("load tie → keeps the CURRENT assignment (stability)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: "c2", candidates: ["c1", "c2"] },
    ]);
    expect(r[0]!.preferred).toBe("c2");
  });

  it("picks a fallback (2nd best candidate)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: null, candidates: ["c1", "c2"] },
    ]);
    expect(r[0]!.fallback).not.toBeNull();
    expect(r[0]!.preferred).not.toBe(r[0]!.fallback);
  });

  it("no candidates → preferred/fallback null (discovered group without a chip)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: null, candidates: [] },
    ]);
    expect(r).toEqual([{ groupId: "g1", preferred: null, fallback: null }]);
  });
});
