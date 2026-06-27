// Canonical GROUP rules — PURE unit tests (no DB). Pins the single source of truth
// in @divulga/contracts (groups.ts): the dispatch-target eligibility conjunction,
// the inert/freeze predicates, and the raw-SQL fragment shape.
//
// cancelGroupJobs (groups/jobs.ts) and makeGroupLifecycle (groups/service.ts) are
// IMPURE (DB writes) and are exercised by the integration path / live de-risk, not
// here — this suite stays pure-offline.

import { describe, expect, it } from "vitest";

import {
  GROUP_ELIGIBLE,
  isGroupEligible,
  isInert,
  isGroupActive,
  sqlGroupEligible,
} from "@divulga/contracts";

describe("isGroupEligible — the dispatch-target conjunction", () => {
  // EVERY combination of the real enum values: LifecycleState × GroupMembership ×
  // enabled (3 × 5 × 2 = 30 cases). Only (active, active, true) is eligible — this
  // pins that full/ineligible/discovered are rejected exactly like left/disabled.
  const states = ["active", "disabled", "archived"] as const;
  const memberships = ["discovered", "active", "left", "full", "ineligible"] as const;
  const enabledVals = [true, false] as const;

  for (const state of states) {
    for (const membership of memberships) {
      for (const enabled of enabledVals) {
        const expected =
          state === "active" && membership === "active" && enabled === true;
        it(`state=${state} membership=${membership} enabled=${enabled} → ${expected}`, () => {
          expect(isGroupEligible({ state, membership, enabled })).toBe(expected);
        });
      }
    }
  }

  it("the only eligible combination is active + active + enabled", () => {
    expect(isGroupEligible({ state: "active", membership: "active", enabled: true })).toBe(true);
  });

  it("a membership='left' group is NOT eligible (the latent-bug case)", () => {
    expect(isGroupEligible({ state: "active", membership: "left", enabled: true })).toBe(false);
  });

  it("a membership='full' group is NOT eligible", () => {
    expect(isGroupEligible({ state: "active", membership: "full", enabled: true })).toBe(false);
  });

  it("the GROUP_ELIGIBLE constant matches the predicate's accepted shape", () => {
    expect(isGroupEligible(GROUP_ELIGIBLE)).toBe(true);
    expect(GROUP_ELIGIBLE).toEqual({ state: "active", membership: "active", enabled: true });
  });
});

describe("isInert — frozen unless active", () => {
  it("active is NOT inert", () => {
    expect(isInert("active")).toBe(false);
  });
  it("disabled is inert", () => {
    expect(isInert("disabled")).toBe(true);
  });
  it("any non-active state (e.g. archived) is inert", () => {
    expect(isInert("archived")).toBe(true);
  });
});

describe("isGroupActive — exact active check", () => {
  it("active → true", () => {
    expect(isGroupActive("active")).toBe(true);
  });
  it("disabled → false", () => {
    expect(isGroupActive("disabled")).toBe(false);
  });
  it("is the inverse of isInert", () => {
    for (const s of ["active", "disabled", "archived", "anything"]) {
      expect(isGroupActive(s)).toBe(!isInert(s));
    }
  });
});

describe("sqlGroupEligible — raw-SQL fragment shape", () => {
  it("defaults to the 'g' alias and ANDs state+membership+enabled", () => {
    expect(sqlGroupEligible()).toBe(
      "g.state = 'active' AND g.membership = 'active' AND g.enabled = true",
    );
  });

  it("honors a custom alias", () => {
    expect(sqlGroupEligible("grp")).toBe(
      "grp.state = 'active' AND grp.membership = 'active' AND grp.enabled = true",
    );
  });

  it("covers exactly the three eligibility columns (no leftovers)", () => {
    const sql = sqlGroupEligible("g");
    expect(sql).toContain("g.state = 'active'");
    expect(sql).toContain("g.membership = 'active'");
    expect(sql).toContain("g.enabled = true");
  });
});
