// A4 — agregação do status do disparo rápido. PURO (sem DB): exercita só a regra
// de decisão `decidirStatusDisparo` (espelho de disparo-rapido.md §Status).

import { describe, expect, it } from "vitest";

import { decidirStatusDisparo } from "./disparo-terminal.js";

describe("decidirStatusDisparo", () => {
  it("sem pedidos → null (nada a fechar)", () => {
    expect(decidirStatusDisparo({ total: 0, pendentes: 0, entregues: 0 })).toBeNull();
  });

  it("quórum incompleto (há pendentes) → null: continua `enviando`", () => {
    // 2 de 3 terminaram, 1 ainda pendente (ex.: grupo descoberto) → NÃO fecha.
    expect(decidirStatusDisparo({ total: 3, pendentes: 1, entregues: 2 })).toBeNull();
  });

  it("todos entregues → concluido (✅)", () => {
    expect(decidirStatusDisparo({ total: 3, pendentes: 0, entregues: 3 })).toBe("concluido");
  });

  it("ninguém recebeu → falhou (❌)", () => {
    // todos terminais, 0 entregues (todos nao_entregue/cancelado).
    expect(decidirStatusDisparo({ total: 3, pendentes: 0, entregues: 0 })).toBe("falhou");
  });

  it("alguns sim, outros não → parcial (⚠️)", () => {
    expect(decidirStatusDisparo({ total: 3, pendentes: 0, entregues: 1 })).toBe("parcial");
  });

  it("é monotônico no sentido de quórum: 1 grupo, entregue → concluido", () => {
    expect(decidirStatusDisparo({ total: 1, pendentes: 0, entregues: 1 })).toBe("concluido");
  });

  it("1 grupo não entregue → falhou (não parcial)", () => {
    expect(decidirStatusDisparo({ total: 1, pendentes: 0, entregues: 0 })).toBe("falhou");
  });
});
