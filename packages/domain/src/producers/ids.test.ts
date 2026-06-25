// Deterministic job_id + cooldown cycle — pure (no DB). PRODUCERS §0.

import { describe, expect, it } from "vitest";

import { cooldownCycle, campaignJobId, blastJobId } from "./ids.js";

describe("campaignJobId", () => {
  const base = {
    accountId: "conta-1",
    canonicalProductId: "prod-1",
    groupId: "grupo-1",
    cycle: 42n,
  };

  it("is deterministic: same components → same id", () => {
    expect(campaignJobId(base)).toBe(campaignJobId(base));
  });

  it("changes when the cycle changes (new cooldown → new job)", () => {
    expect(campaignJobId(base)).not.toBe(campaignJobId({ ...base, cycle: 43n }));
  });

  it("changes per group, product and account", () => {
    const id = campaignJobId(base);
    expect(id).not.toBe(campaignJobId({ ...base, groupId: "grupo-2" }));
    expect(id).not.toBe(campaignJobId({ ...base, canonicalProductId: "prod-2" }));
    expect(id).not.toBe(campaignJobId({ ...base, accountId: "conta-2" }));
  });

  it("does not collide with a quick blast of the same account/group", () => {
    const campaign = campaignJobId(base);
    const blast = blastJobId({
      accountId: base.accountId,
      blastId: base.canonicalProductId,
      groupId: base.groupId,
    });
    expect(campaign).not.toBe(blast);
  });

  it("format: 64 hex chars (sha-256)", () => {
    expect(campaignJobId(base)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("blastJobId", () => {
  const base = { accountId: "conta-1", blastId: "disp-1", groupId: "grupo-1" };

  it("is deterministic: replay of the same blastId → same id", () => {
    expect(blastJobId(base)).toBe(blastJobId(base));
  });

  it("changes per group and blastId", () => {
    expect(blastJobId(base)).not.toBe(blastJobId({ ...base, groupId: "grupo-2" }));
    expect(blastJobId(base)).not.toBe(blastJobId({ ...base, blastId: "disp-2" }));
  });
});

describe("cooldownCycle", () => {
  it("floor(now/duration): same cycle within the window", () => {
    const dur = 43_200_000; // 12h
    const t0 = 0;
    const t1 = dur - 1;
    expect(cooldownCycle(t0, dur)).toBe(0n);
    expect(cooldownCycle(t1, dur)).toBe(0n);
    expect(cooldownCycle(dur, dur)).toBe(1n);
  });

  it("rejects a non-positive duration", () => {
    expect(() => cooldownCycle(1000, 0)).toThrow(RangeError);
  });
});
