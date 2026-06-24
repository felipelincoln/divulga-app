// C4 — cálculo do intervalo_seg por rate_key (predicado PURO que espelha a
// cláusula SQL do tickGating).

import { describe, expect, it } from "vitest";

import { intervaloLiberado } from "./fila.js";

const T = (ms: number) => new Date(ms);

describe("intervaloLiberado — enforce do intervalo_seg por rate_key", () => {
  it("nunca liberada (null) → libera", () => {
    expect(intervaloLiberado(null, 60, T(1_000_000))).toBe(true);
    expect(intervaloLiberado(undefined, 60, T(1_000_000))).toBe(true);
  });

  it("dentro do intervalo desde a última liberação → NÃO libera", () => {
    // última às 1000s, intervalo 60s, agora 1030s → ainda dentro.
    expect(intervaloLiberado(T(1_000_000), 60, T(1_030_000))).toBe(false);
  });

  it("exatamente no limite (ultima + intervalo == agora) → libera", () => {
    expect(intervaloLiberado(T(1_000_000), 60, T(1_060_000))).toBe(true);
  });

  it("após o intervalo → libera", () => {
    expect(intervaloLiberado(T(1_000_000), 60, T(1_120_000))).toBe(true);
  });

  it("intervalo 0 (disparo rápido) → sempre libera após a última", () => {
    expect(intervaloLiberado(T(1_000_000), 0, T(1_000_000))).toBe(true);
    expect(intervaloLiberado(T(1_000_000), 0, T(1_000_001))).toBe(true);
  });
});
