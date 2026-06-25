// Atribuidor — núcleo PURO do guloso least-loaded/estável (sem DB). DESIGN §7.

import { describe, expect, it } from "vitest";

import { plan } from "./atribuidor.js";

describe("planejar (least-loaded, forçados, estável)", () => {
  it("grupo com 1 único candidato é FORÇADO a ele (sem fallback)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: null, candidates: ["c1"] },
    ]);
    expect(r).toEqual([{ groupId: "g1", preferred: "c1", fallback: null }]);
  });

  it("balanceia por carga (volume): cada chip recebe um dos dois grupos pesados", () => {
    const r = plan([
      { groupId: "g1", volume: 100, currentPreferred: null, candidates: ["c1", "c2"] },
      { groupId: "g2", volume: 100, currentPreferred: null, candidates: ["c1", "c2"] },
    ]);
    const preferidos = r.map((x) => x.preferred);
    expect(new Set(preferidos)).toEqual(new Set(["c1", "c2"]));
  });

  it("forçado primeiro desloca o least-loaded do resto", () => {
    // g1 forçado a c1 (carga 100). g2 livre entre c1/c2 → vai p/ c2 (menos carga).
    const r = plan([
      { groupId: "g1", volume: 100, currentPreferred: null, candidates: ["c1"] },
      { groupId: "g2", volume: 10, currentPreferred: null, candidates: ["c1", "c2"] },
    ]);
    const g2 = r.find((x) => x.groupId === "g2")!;
    expect(g2.preferred).toBe("c2");
  });

  it("empate de carga → mantém a atribuição ATUAL (estabilidade)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: "c2", candidates: ["c1", "c2"] },
    ]);
    expect(r[0]!.preferred).toBe("c2");
  });

  it("escolhe um fallback (2º melhor candidato)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: null, candidates: ["c1", "c2"] },
    ]);
    expect(r[0]!.fallback).not.toBeNull();
    expect(r[0]!.preferred).not.toBe(r[0]!.fallback);
  });

  it("sem candidatos → preferido/fallback null (grupo descoberto sem chip)", () => {
    const r = plan([
      { groupId: "g1", volume: 10, currentPreferred: null, candidates: [] },
    ]);
    expect(r).toEqual([{ groupId: "g1", preferred: null, fallback: null }]);
  });
});
