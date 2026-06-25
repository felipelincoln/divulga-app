// Force discriminator invariant — PURE (no DB).
//
// This pins the invariant the `requeuePending` exclusion (Bug 2) relies on: a
// FORCED job writes its reservation_cooldown with forced_seq = deriveForcedSeq(key),
// which is ALWAYS non-empty, while a normal/round reservation uses ''. So the SQL
// guard `rc.forced_seq = ''` in requeuePending cleanly keeps ONLY normal jobs and
// never re-stamps a freshly-forced, not-yet-leased job into a future round.

import { describe, expect, it } from "vitest";

import { deriveForcedSeq, forcedJobId } from "./ids.js";
import { campaignJobId } from "../producers/ids.js";

describe("force discriminator (requeue exclusion invariant)", () => {
  it("deriveForcedSeq is always NON-EMPTY (distinguishable from the normal forced_seq='')", () => {
    for (const key of ["k", "force:abc", "x".repeat(200), "🤝", "0"]) {
      const seq = deriveForcedSeq(key);
      expect(seq).not.toBe(""); // a forced reservation never collides with forced_seq=''
      expect(seq.length).toBe(32);
    }
  });

  it("a forced job_id differs from the normal job_id of the SAME (product × group × cycle)", () => {
    const base = {
      accountId: "acc-1",
      canonicalProductId: "prod-1",
      groupId: "grp-1",
      cycle: 42n,
    };
    const normal = campaignJobId(base);
    const forced = forcedJobId({ ...base, forcedSeq: deriveForcedSeq("op-action-1") });
    // distinct id ⇒ the forced job is its own row; the requeue's forced_seq='' guard
    // (which keys off the reservation, not the job_id) is what excludes it.
    expect(forced).not.toBe(normal);
  });

  it("same idempotency-key ⇒ same forced_seq (idempotent double-click, no doubling)", () => {
    expect(deriveForcedSeq("same-key")).toBe(deriveForcedSeq("same-key"));
    expect(deriveForcedSeq("key-a")).not.toBe(deriveForcedSeq("key-b"));
  });
});
