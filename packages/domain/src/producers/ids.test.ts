// id_pedido determinístico + ciclo de cooldown — puro (sem DB). PRODUCERS §0.

import { describe, expect, it } from "vitest";

import { cooldownCycle, campaignJobId, blastJobId } from "./ids.js";

describe("idPedidoCampanha", () => {
  const base = {
    accountId: "conta-1",
    canonicalProductId: "prod-1",
    groupId: "grupo-1",
    cycle: 42n,
  };

  it("é determinístico: mesmos componentes → mesmo id", () => {
    expect(campaignJobId(base)).toBe(campaignJobId(base));
  });

  it("muda quando o ciclo muda (cooldown novo → pedido novo)", () => {
    expect(campaignJobId(base)).not.toBe(campaignJobId({ ...base, cycle: 43n }));
  });

  it("muda por grupo, produto e conta", () => {
    const id = campaignJobId(base);
    expect(id).not.toBe(campaignJobId({ ...base, groupId: "grupo-2" }));
    expect(id).not.toBe(campaignJobId({ ...base, canonicalProductId: "prod-2" }));
    expect(id).not.toBe(campaignJobId({ ...base, accountId: "conta-2" }));
  });

  it("não colide com disparo rápido do mesmo conta/grupo", () => {
    const campaign = campaignJobId(base);
    const blast = blastJobId({
      accountId: base.accountId,
      blastId: base.canonicalProductId,
      groupId: base.groupId,
    });
    expect(campaign).not.toBe(blast);
  });

  it("formato: 64 chars hex (sha-256)", () => {
    expect(campaignJobId(base)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("idPedidoDisparo", () => {
  const base = { accountId: "conta-1", blastId: "disp-1", groupId: "grupo-1" };

  it("é determinístico: replay do mesmo disparoId → mesmo id", () => {
    expect(blastJobId(base)).toBe(blastJobId(base));
  });

  it("muda por grupo e disparoId", () => {
    expect(blastJobId(base)).not.toBe(blastJobId({ ...base, groupId: "grupo-2" }));
    expect(blastJobId(base)).not.toBe(blastJobId({ ...base, blastId: "disp-2" }));
  });
});

describe("cicloCooldown", () => {
  it("floor(agora/duracao): mesmo ciclo dentro da janela", () => {
    const dur = 43_200_000; // 12h
    const t0 = 0;
    const t1 = dur - 1;
    expect(cooldownCycle(t0, dur)).toBe(0n);
    expect(cooldownCycle(t1, dur)).toBe(0n);
    expect(cooldownCycle(dur, dur)).toBe(1n);
  });

  it("rejeita duração não-positiva", () => {
    expect(() => cooldownCycle(1000, 0)).toThrow(RangeError);
  });
});
