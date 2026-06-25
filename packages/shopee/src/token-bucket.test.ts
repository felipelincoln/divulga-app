// Token-bucket da chave central — limita RPS global e teto por conta.

import { describe, expect, it } from "vitest";

import { TokenBucket } from "./token-bucket.js";

describe("TokenBucket", () => {
  it("limita o burst global (capacidade) e depois degrada", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 3, globalRefillPerSec: 0, perAccountCapacity: 100, perAccountRefillPerSec: 0 },
      () => t,
    );
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(false); // estourou o global
  });

  it("teto por conta impede monopólio mesmo com folga global", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 100, globalRefillPerSec: 0, perAccountCapacity: 2, perAccountRefillPerSec: 0 },
      () => t,
    );
    expect(tb.tryConsume("abusiva")).toBe(true);
    expect(tb.tryConsume("abusiva")).toBe(true);
    expect(tb.tryConsume("abusiva")).toBe(false); // teto da conta
    // outra conta ainda tem quota (global tem folga).
    expect(tb.tryConsume("outra")).toBe(true);
  });

  it("recarrega com o tempo (refill por segundo)", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 1, globalRefillPerSec: 1, perAccountCapacity: 100, perAccountRefillPerSec: 100 },
      () => t,
    );
    expect(tb.tryConsume("a")).toBe(true);
    expect(tb.tryConsume("a")).toBe(false);
    t = 1000; // +1s → +1 token global
    expect(tb.tryConsume("a")).toBe(true);
  });

  it("não acumula acima da capacidade", () => {
    let t = 0;
    const tb = new TokenBucket(
      { globalCapacity: 2, globalRefillPerSec: 10, perAccountCapacity: 100, perAccountRefillPerSec: 100 },
      () => t,
    );
    t = 100_000; // muito tempo → satura na capacidade (2), não além
    expect(tb.globalAvailable()).toBe(2);
  });
});
