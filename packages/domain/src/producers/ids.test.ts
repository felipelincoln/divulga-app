// id_pedido determinístico + ciclo de cooldown — puro (sem DB). PRODUCERS §0.

import { describe, expect, it } from "vitest";

import { cicloCooldown, idPedidoCampanha, idPedidoDisparo } from "./ids.js";

describe("idPedidoCampanha", () => {
  const base = {
    contaId: "conta-1",
    produtoCanonicoId: "prod-1",
    grupoId: "grupo-1",
    ciclo: 42n,
  };

  it("é determinístico: mesmos componentes → mesmo id", () => {
    expect(idPedidoCampanha(base)).toBe(idPedidoCampanha(base));
  });

  it("muda quando o ciclo muda (cooldown novo → pedido novo)", () => {
    expect(idPedidoCampanha(base)).not.toBe(idPedidoCampanha({ ...base, ciclo: 43n }));
  });

  it("muda por grupo, produto e conta", () => {
    const id = idPedidoCampanha(base);
    expect(id).not.toBe(idPedidoCampanha({ ...base, grupoId: "grupo-2" }));
    expect(id).not.toBe(idPedidoCampanha({ ...base, produtoCanonicoId: "prod-2" }));
    expect(id).not.toBe(idPedidoCampanha({ ...base, contaId: "conta-2" }));
  });

  it("não colide com disparo rápido do mesmo conta/grupo", () => {
    const campanha = idPedidoCampanha(base);
    const disparo = idPedidoDisparo({
      contaId: base.contaId,
      disparoId: base.produtoCanonicoId,
      grupoId: base.grupoId,
    });
    expect(campanha).not.toBe(disparo);
  });

  it("formato: 64 chars hex (sha-256)", () => {
    expect(idPedidoCampanha(base)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("idPedidoDisparo", () => {
  const base = { contaId: "conta-1", disparoId: "disp-1", grupoId: "grupo-1" };

  it("é determinístico: replay do mesmo disparoId → mesmo id", () => {
    expect(idPedidoDisparo(base)).toBe(idPedidoDisparo(base));
  });

  it("muda por grupo e disparoId", () => {
    expect(idPedidoDisparo(base)).not.toBe(idPedidoDisparo({ ...base, grupoId: "grupo-2" }));
    expect(idPedidoDisparo(base)).not.toBe(idPedidoDisparo({ ...base, disparoId: "disp-2" }));
  });
});

describe("cicloCooldown", () => {
  it("floor(agora/duracao): mesmo ciclo dentro da janela", () => {
    const dur = 43_200_000; // 12h
    const t0 = 0;
    const t1 = dur - 1;
    expect(cicloCooldown(t0, dur)).toBe(0n);
    expect(cicloCooldown(t1, dur)).toBe(0n);
    expect(cicloCooldown(dur, dur)).toBe(1n);
  });

  it("rejeita duração não-positiva", () => {
    expect(() => cicloCooldown(1000, 0)).toThrow(RangeError);
  });
});
