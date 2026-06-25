// MONTAGEM §3 — sorteio determinístico de variáveis por id_pedido.

import { describe, expect, it } from "vitest";

import { resolveVariables, drawValue } from "./variaveis.js";
import type { VariableLib } from "./tipos.js";

describe("sortearValor — determinismo", () => {
  const values = ["A", "B", "C", "D"];

  it("mesmo id_pedido ⇒ MESMO valor (estável entre retentativas)", () => {
    const v1 = drawValue("saudacao", values, "pedido-xyz");
    const v2 = drawValue("saudacao", values, "pedido-xyz");
    expect(v1).toBe(v2);
  });

  it("ids diferentes distribuem (não colapsa num só valor)", () => {
    const escolhidos = new Set<string>();
    for (let i = 0; i < 200; i++) {
      escolhidos.add(drawValue("saudacao", values, `pedido-${i}`));
    }
    // com 200 ids e 4 valores, deve cobrir os 4.
    expect(escolhidos.size).toBe(4);
  });

  it("sempre escolhe um valor da lista", () => {
    for (let i = 0; i < 50; i++) {
      expect(values).toContain(drawValue("s", values, `p-${i}`));
    }
  });

  it("slug entra no hash: variáveis distintas não correlacionam o índice", () => {
    // não devem ser SEMPRE iguais p/ o mesmo pedido.
    let diferiu = false;
    for (let i = 0; i < 50; i++) {
      const a = drawValue("saudacao", values, `p-${i}`);
      const b = drawValue("chamada", values, `p-${i}`);
      if (a !== b) diferiu = true;
    }
    expect(diferiu).toBe(true);
  });

  it("lista vazia ⇒ vazio (nunca falha)", () => {
    expect(drawValue("s", [], "qualquer")).toBe("");
  });

  it("lista de 1 ⇒ sempre esse valor", () => {
    expect(drawValue("s", ["único"], "p1")).toBe("único");
    expect(drawValue("s", ["único"], "p2")).toBe("único");
  });
});

describe("resolverVariaveis — mapa por pedido", () => {
  const lib: VariableLib[] = [
    { slug: "saudacao", values: ["Oi", "Olá", "E aí"] },
    { slug: "chamada", values: ["Corre!", "Aproveite!"] },
    { slug: "vazia", values: [] },
  ];

  it("resolve cada slug e é estável por id_pedido", () => {
    const m1 = resolveVariables(lib, "ped-1");
    const m2 = resolveVariables(lib, "ped-1");
    expect(m1.get("saudacao")).toBe(m2.get("saudacao"));
    expect(m1.get("chamada")).toBe(m2.get("chamada"));
    expect(lib[0]!.values).toContain(m1.get("saudacao"));
  });

  it("variável de lista vazia resolve string vazia", () => {
    expect(resolveVariables(lib, "ped-1").get("vazia")).toBe("");
  });

  it("slug duplicado: o primeiro vence", () => {
    const dup: VariableLib[] = [
      { slug: "x", values: ["primeiro"] },
      { slug: "x", values: ["segundo"] },
    ];
    expect(resolveVariables(dup, "p").get("x")).toBe("primeiro");
  });
});
