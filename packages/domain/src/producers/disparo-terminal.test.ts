// A4 — agregação do status do disparo rápido. PURO (sem DB): exercita só a regra
// de decisão `decidirStatusDisparo` (espelho de disparo-rapido.md §Status).

import { describe, expect, it } from "vitest";

import { decideBlastStatus } from "./disparo-terminal.js";

describe("decidirStatusDisparo", () => {
  it("sem pedidos → null (nada a fechar)", () => {
    expect(decideBlastStatus({ total: 0, pending: 0, delivered: 0 })).toBeNull();
  });

  it("quórum incompleto (há pendentes) → null: continua `enviando`", () => {
    // 2 de 3 terminaram, 1 ainda pendente (ex.: grupo descoberto) → NÃO fecha.
    expect(decideBlastStatus({ total: 3, pending: 1, delivered: 2 })).toBeNull();
  });

  it("todos entregues → concluido (✅)", () => {
    expect(decideBlastStatus({ total: 3, pending: 0, delivered: 3 })).toBe("completed");
  });

  it("ninguém recebeu → falhou (❌)", () => {
    // todos terminais, 0 entregues (todos nao_entregue/cancelado).
    expect(decideBlastStatus({ total: 3, pending: 0, delivered: 0 })).toBe("failed");
  });

  it("alguns sim, outros não → parcial (⚠️)", () => {
    expect(decideBlastStatus({ total: 3, pending: 0, delivered: 1 })).toBe("partial");
  });

  it("é monotônico no sentido de quórum: 1 grupo, entregue → concluido", () => {
    expect(decideBlastStatus({ total: 1, pending: 0, delivered: 1 })).toBe("completed");
  });

  it("1 grupo não entregue → falhou (não parcial)", () => {
    expect(decideBlastStatus({ total: 1, pending: 0, delivered: 0 })).toBe("failed");
  });
});
