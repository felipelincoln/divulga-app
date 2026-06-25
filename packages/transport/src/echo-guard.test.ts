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
  it("ehNosso=false antes de registrar", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    expect(await g.isOurs(A, M1)).toBe(false);
  });

  it("registrar torna ehNosso=true", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    await g.register(A, M1);
    expect(await g.isOurs(A, M1)).toBe(true);
  });

  it("registrar é idempotente (mesmo id determinístico não duplica)", async () => {
    const store = new InMemoryOutboundStore();
    const g = createEchoGuard(store);
    await g.register(A, M1);
    await g.register(A, M1);
    expect(store.size).toBe(1);
  });

  it("escopo por chip: M1 de A não é nosso em B", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    await g.register(A, M1);
    expect(await g.isOurs(B, M1)).toBe(false);
  });

  it("escopo por messageId: M2 não casa M1", async () => {
    const g = createEchoGuard(new InMemoryOutboundStore());
    await g.register(A, M1);
    expect(await g.isOurs(A, M2)).toBe(false);
  });
});
