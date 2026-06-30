// Pure rules of the invite router (no DB). The reservation race, routing, RLS
// isolation and persistence are covered by the live e2e — these lock the two pure
// derivations the CRUD + reconcile share.

import { describe, it, expect } from "vitest";

import { seedSpace, diffGroupSet } from "@divulga/contracts";

describe("seedSpace", () => {
  it("is limit − members, clamped at 0", () => {
    expect(seedSpace(1024, 100)).toBe(924);
    expect(seedSpace(1024, 1024)).toBe(0);
    expect(seedSpace(1024, 5000)).toBe(0); // over-full never goes negative
  });

  it("seeds the FULL limit when the member count is unknown (routes immediately)", () => {
    // bug 4.2: a brand-new link/group must route before the first reconcile.
    expect(seedSpace(1024, null)).toBe(1024);
    expect(seedSpace(1024, undefined)).toBe(1024);
    expect(seedSpace(1024, 0)).toBe(1024);
  });

  it("respects a custom member limit", () => {
    expect(seedSpace(256, 200)).toBe(56);
  });
});

describe("diffGroupSet", () => {
  it("splits the target re-sync into remove / insert / keep", () => {
    const d = diffGroupSet(["a", "b", "c"], ["b", "c", "d"]);
    expect(d.remove).toEqual(["a"]);
    expect(d.insert).toEqual(["d"]);
    expect([...d.keep].sort()).toEqual(["b", "c"]);
  });

  it("keeps survivors untouched so their estimated_space is preserved (bug 4.3)", () => {
    const d = diffGroupSet(["a", "b"], ["a", "b"]);
    expect(d.remove).toEqual([]);
    expect(d.insert).toEqual([]);
    expect([...d.keep].sort()).toEqual(["a", "b"]);
  });

  it("empty target removes everything", () => {
    const d = diffGroupSet(["a", "b"], []);
    expect([...d.remove].sort()).toEqual(["a", "b"]);
    expect(d.insert).toEqual([]);
    expect(d.keep).toEqual([]);
  });

  it("inserts everything onto an empty current set", () => {
    const d = diffGroupSet([], ["a", "b"]);
    expect(d.insert).toEqual(["a", "b"]);
    expect(d.remove).toEqual([]);
  });

  it("dedups both sides", () => {
    const d = diffGroupSet(["a", "a"], ["a", "b", "b"]);
    expect(d.insert).toEqual(["b"]);
    expect(d.keep).toEqual(["a"]);
    expect(d.remove).toEqual([]);
  });
});
