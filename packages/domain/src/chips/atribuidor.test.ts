// Atribuidor — núcleo PURO do guloso least-loaded/estável (sem DB). DESIGN §7.

import { describe, expect, it } from "vitest";

import { planejar } from "./atribuidor.js";

describe("planejar (least-loaded, forçados, estável)", () => {
  it("grupo com 1 único candidato é FORÇADO a ele (sem fallback)", () => {
    const r = planejar([
      { grupoId: "g1", volume: 10, atualPreferido: null, candidatos: ["c1"] },
    ]);
    expect(r).toEqual([{ grupoId: "g1", preferido: "c1", fallback: null }]);
  });

  it("balanceia por carga (volume): cada chip recebe um dos dois grupos pesados", () => {
    const r = planejar([
      { grupoId: "g1", volume: 100, atualPreferido: null, candidatos: ["c1", "c2"] },
      { grupoId: "g2", volume: 100, atualPreferido: null, candidatos: ["c1", "c2"] },
    ]);
    const preferidos = r.map((x) => x.preferido);
    expect(new Set(preferidos)).toEqual(new Set(["c1", "c2"]));
  });

  it("forçado primeiro desloca o least-loaded do resto", () => {
    // g1 forçado a c1 (carga 100). g2 livre entre c1/c2 → vai p/ c2 (menos carga).
    const r = planejar([
      { grupoId: "g1", volume: 100, atualPreferido: null, candidatos: ["c1"] },
      { grupoId: "g2", volume: 10, atualPreferido: null, candidatos: ["c1", "c2"] },
    ]);
    const g2 = r.find((x) => x.grupoId === "g2")!;
    expect(g2.preferido).toBe("c2");
  });

  it("empate de carga → mantém a atribuição ATUAL (estabilidade)", () => {
    const r = planejar([
      { grupoId: "g1", volume: 10, atualPreferido: "c2", candidatos: ["c1", "c2"] },
    ]);
    expect(r[0]!.preferido).toBe("c2");
  });

  it("escolhe um fallback (2º melhor candidato)", () => {
    const r = planejar([
      { grupoId: "g1", volume: 10, atualPreferido: null, candidatos: ["c1", "c2"] },
    ]);
    expect(r[0]!.fallback).not.toBeNull();
    expect(r[0]!.preferido).not.toBe(r[0]!.fallback);
  });

  it("sem candidatos → preferido/fallback null (grupo descoberto sem chip)", () => {
    const r = planejar([
      { grupoId: "g1", volume: 10, atualPreferido: null, candidatos: [] },
    ]);
    expect(r).toEqual([{ grupoId: "g1", preferido: null, fallback: null }]);
  });
});
