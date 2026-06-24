import { describe, expect, it } from "vitest";

import {
  criarEchoGuard,
  InMemoryOutboundStore,
} from "./echo-guard.js";
import type { ChipId, MessageId } from "@divulga/contracts";

const A = "chip-a" as ChipId;
const B = "chip-b" as ChipId;
const M1 = "m1" as MessageId;
const M2 = "m2" as MessageId;

describe("EchoGuard (InMemoryOutboundStore)", () => {
  it("ehNosso=false antes de registrar", async () => {
    const g = criarEchoGuard(new InMemoryOutboundStore());
    expect(await g.ehNosso(A, M1)).toBe(false);
  });

  it("registrar torna ehNosso=true", async () => {
    const g = criarEchoGuard(new InMemoryOutboundStore());
    await g.registrar(A, M1);
    expect(await g.ehNosso(A, M1)).toBe(true);
  });

  it("registrar é idempotente (mesmo id determinístico não duplica)", async () => {
    const store = new InMemoryOutboundStore();
    const g = criarEchoGuard(store);
    await g.registrar(A, M1);
    await g.registrar(A, M1);
    expect(store.tamanho).toBe(1);
  });

  it("escopo por chip: M1 de A não é nosso em B", async () => {
    const g = criarEchoGuard(new InMemoryOutboundStore());
    await g.registrar(A, M1);
    expect(await g.ehNosso(B, M1)).toBe(false);
  });

  it("escopo por messageId: M2 não casa M1", async () => {
    const g = criarEchoGuard(new InMemoryOutboundStore());
    await g.registrar(A, M1);
    expect(await g.ehNosso(A, M2)).toBe(false);
  });
});
