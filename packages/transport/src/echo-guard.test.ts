import { describe, expect, it } from "vitest";

import {
  createEchoGuard,
  InMemoryOutboundStore,
} from "./echo-guard.js";
import type { ChipId, MessageId } from "@divulga/contracts";

const A = "chip-a" as ChipId;
const B = "chip-b" as ChipId;
const M1 = "m1" as MessageId;
const M2 = "m2" as MessageId;

describe("EchoGuard (InMemoryOutboundStore)", () => {
  it("isOurs=false before registering", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    expect(await g.isOurs(A, M1)).toBe(false);
  });

  it("registering makes isOurs=true", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    await g.register(A, M1);
    expect(await g.isOurs(A, M1)).toBe(true);
  });

  it("registering is idempotent (same deterministic id does not duplicate)", async () => {
    const store = new InMemoryOutboundStore();
    const g = createEchoGuard(store);
    await g.register(A, M1);
    await g.register(A, M1);
    expect(store.size).toBe(1);
  });

  it("scoped per chip: M1 from A is not ours in B", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    await g.register(A, M1);
    expect(await g.isOurs(B, M1)).toBe(false);
  });

  it("scoped per messageId: M2 does not match M1", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    await g.register(A, M1);
    expect(await g.isOurs(A, M2)).toBe(false);
  });
});
