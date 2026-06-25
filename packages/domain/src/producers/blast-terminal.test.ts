// A4 — quick-blast status aggregation. PURE (no DB): exercises only the decision
// rule `decideBlastStatus` (mirror of disparo-rapido.md §Status).

import { describe, expect, it } from "vitest";

import { decideBlastStatus } from "./blast-terminal.js";

describe("decideBlastStatus", () => {
  it("no jobs → null (nothing to close)", () => {
    expect(decideBlastStatus({ total: 0, pending: 0, delivered: 0 })).toBeNull();
  });

  it("incomplete quorum (there are pending) → null: stays `sending`", () => {
    // 2 of 3 finished, 1 still pending (e.g. discovered group) → does NOT close.
    expect(decideBlastStatus({ total: 3, pending: 1, delivered: 2 })).toBeNull();
  });

  it("all delivered → completed (✅)", () => {
    expect(decideBlastStatus({ total: 3, pending: 0, delivered: 3 })).toBe("completed");
  });

  it("nobody received → failed (❌)", () => {
    // all terminal, 0 delivered (all not_delivered/cancelled).
    expect(decideBlastStatus({ total: 3, pending: 0, delivered: 0 })).toBe("failed");
  });

  it("some yes, some no → partial (⚠️)", () => {
    expect(decideBlastStatus({ total: 3, pending: 0, delivered: 1 })).toBe("partial");
  });

  it("is monotonic in the quorum sense: 1 group, delivered → completed", () => {
    expect(decideBlastStatus({ total: 1, pending: 0, delivered: 1 })).toBe("completed");
  });

  it("1 group not delivered → failed (not partial)", () => {
    expect(decideBlastStatus({ total: 1, pending: 0, delivered: 0 })).toBe("failed");
  });
});
