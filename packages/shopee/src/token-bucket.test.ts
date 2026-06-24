// Token-bucket da chave central — limita RPS global e teto por conta.

import { describe, expect, it } from "vitest";

import { TokenBucket } from "./token-bucket.js";

describe("TokenBucket", () => {
  it("limita o burst global (capacidade) e depois degrada", () => {
    let t = 0;
    const tb = new TokenBucket(
      { capacidadeGlobal: 3, refillGlobalPorSeg: 0, capacidadePorConta: 100, refillPorContaPorSeg: 0 },
      () => t,
    );
    expect(tb.tentarConsumir("a")).toBe(true);
    expect(tb.tentarConsumir("a")).toBe(true);
    expect(tb.tentarConsumir("a")).toBe(true);
    expect(tb.tentarConsumir("a")).toBe(false); // estourou o global
  });

  it("teto por conta impede monopólio mesmo com folga global", () => {
    let t = 0;
    const tb = new TokenBucket(
      { capacidadeGlobal: 100, refillGlobalPorSeg: 0, capacidadePorConta: 2, refillPorContaPorSeg: 0 },
      () => t,
    );
    expect(tb.tentarConsumir("abusiva")).toBe(true);
    expect(tb.tentarConsumir("abusiva")).toBe(true);
    expect(tb.tentarConsumir("abusiva")).toBe(false); // teto da conta
    // outra conta ainda tem quota (global tem folga).
    expect(tb.tentarConsumir("outra")).toBe(true);
  });

  it("recarrega com o tempo (refill por segundo)", () => {
    let t = 0;
    const tb = new TokenBucket(
      { capacidadeGlobal: 1, refillGlobalPorSeg: 1, capacidadePorConta: 100, refillPorContaPorSeg: 100 },
      () => t,
    );
    expect(tb.tentarConsumir("a")).toBe(true);
    expect(tb.tentarConsumir("a")).toBe(false);
    t = 1000; // +1s → +1 token global
    expect(tb.tentarConsumir("a")).toBe(true);
  });

  it("não acumula acima da capacidade", () => {
    let t = 0;
    const tb = new TokenBucket(
      { capacidadeGlobal: 2, refillGlobalPorSeg: 10, capacidadePorConta: 100, refillPorContaPorSeg: 100 },
      () => t,
    );
    t = 100_000; // muito tempo → satura na capacidade (2), não além
    expect(tb.disponivelGlobal()).toBe(2);
  });
});
