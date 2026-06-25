// Per-dispatch log action classification — PURE (no DB).

import { describe, expect, it } from "vitest";

import { classifyDispatchAction, type DispatchLogRow } from "./dispatch-log.js";

const row = (over: Partial<DispatchLogRow>): DispatchLogRow => ({
  canonicalProductId: "prod-1",
  jobId: null,
  state: null,
  hasDispatch: false,
  ...over,
});

describe("classifyDispatchAction", () => {
  it("delivered job WITH a dispatch (real sent message) → revert", () => {
    expect(
      classifyDispatchAction(row({ jobId: "job-1", state: "delivered", hasDispatch: true })),
    ).toBe("revert");
  });

  it("job in state 'delivered' even without a dispatch row → revert", () => {
    expect(
      classifyDispatchAction(row({ jobId: "job-1", state: "delivered", hasDispatch: false })),
    ).toBe("revert");
  });

  it("resolved link but NO job for the group (cooldown-blocked, scenario B) → force", () => {
    expect(
      classifyDispatchAction(row({ canonicalProductId: "prod-1", jobId: null })),
    ).toBe("force");
  });

  it("job pending/in-flight (job exists, not delivered, no dispatch) → none", () => {
    expect(
      classifyDispatchAction(row({ jobId: "job-1", state: "pending", hasDispatch: false })),
    ).toBe("none");
  });

  it("unresolved link (no product, no job) → none (nothing was blocked)", () => {
    expect(
      classifyDispatchAction(row({ canonicalProductId: null, jobId: null })),
    ).toBe("none");
  });

  it("a job with a dispatch but not delivered state still counts as a sent message → revert", () => {
    // hasDispatch=true means a Dispatch row exists (the message was committed to a
    // chip) → revertible regardless of the job's exact state.
    expect(
      classifyDispatchAction(row({ jobId: "job-1", state: "pending", hasDispatch: true })),
    ).toBe("revert");
  });
});
