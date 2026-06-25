// Per-dispatch log action classification — PURE (no DB).

import { describe, expect, it } from "vitest";

import { classifyDispatchAction, type DispatchLogRow } from "./dispatch-log.js";

const row = (over: Partial<DispatchLogRow>): DispatchLogRow => ({
  canonicalProductId: "prod-1",
  jobExists: false,
  state: null,
  hasDispatch: false,
  ...over,
});

describe("classifyDispatchAction", () => {
  it("delivered job WITH a dispatch (real sent message) → revert", () => {
    expect(
      classifyDispatchAction(row({ jobExists: true, state: "delivered", hasDispatch: true })),
    ).toBe("revert");
  });

  it("job in state 'delivered' even without a dispatch row → revert", () => {
    expect(
      classifyDispatchAction(row({ jobExists: true, state: "delivered", hasDispatch: false })),
    ).toBe("revert");
  });

  it("resolved link but NO job for the group (cooldown-blocked, scenario B) → force", () => {
    expect(
      classifyDispatchAction(row({ canonicalProductId: "prod-1", jobExists: false })),
    ).toBe("force");
  });

  it("job pending/in-flight (job exists, not delivered, no dispatch) → none", () => {
    expect(
      classifyDispatchAction(row({ jobExists: true, state: "pending", hasDispatch: false })),
    ).toBe("none");
  });

  it("unresolved link (no product, no job) → none (nothing was blocked)", () => {
    expect(
      classifyDispatchAction(row({ canonicalProductId: null, jobExists: false })),
    ).toBe("none");
  });

  it("a job with a dispatch but not delivered state still counts as a sent message → revert", () => {
    // hasDispatch=true means a Dispatch row exists (the message was committed to a
    // chip) → revertible regardless of the job's exact state.
    expect(
      classifyDispatchAction(row({ jobExists: true, state: "pending", hasDispatch: true })),
    ).toBe("revert");
  });

  it("resolved link, job exists but eligible/pending → none (not blocked, not yet sent)", () => {
    // A FIRED group that has not yet been dispatched: the job exists (jobExists),
    // so it is NOT a force candidate even though the product resolved.
    expect(
      classifyDispatchAction(
        row({ canonicalProductId: "prod-1", jobExists: true, state: "eligible" }),
      ),
    ).toBe("none");
  });
});
