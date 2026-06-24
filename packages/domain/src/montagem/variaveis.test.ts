// MONTAGEM §3 — sorteio determinístico de variáveis por id_pedido.

import { describe, expect, it } from "vitest";

import { resolverVariaveis, sortearValor } from "./variaveis.js";
import type { VariavelLib } from "./tipos.js";

describe("sortearValor — determinismo", () => {
  const valores = ["A", "B", "C", "D"];

  it("mesmo id_pedido ⇒ MESMO valor (estável entre retentativas)", () => {
    const v1 = sortearValor("saudacao", valores, "pedido-xyz");
    const v2 = sortearValor("saudacao", valores, "pedido-xyz");
    expect(v1).toBe(v2);
  });

  it("ids diferentes distribuem (não colapsa num só valor)", () => {
    const escolhidos = new Set<string>();
    for (let i = 0; i < 200; i++) {
      escolhidos.add(sortearValor("saudacao", valores, `pedido-${i}`));
    }
    // com 200 ids e 4 valores, deve cobrir os 4.
    expect(escolhidos.size).toBe(4);
  });

  it("sempre escolhe um valor da lista", () => {
    for (let i = 0; i < 50; i++) {
      expect(valores).toContain(sortearValor("s", valores, `p-${i}`));
    }
  });

  it("slug entra no hash: variáveis distintas não correlacionam o índice", () => {
    // não devem ser SEMPRE iguais p/ o mesmo pedido.
    let diferiu = false;
    for (let i = 0; i < 50; i++) {
      const a = sortearValor("saudacao", valores, `p-${i}`);
      const b = sortearValor("chamada", valores, `p-${i}`);
      if (a !== b) diferiu = true;
    }
    expect(diferiu).toBe(true);
  });

  it("lista vazia ⇒ vazio (nunca falha)", () => {
    expect(sortearValor("s", [], "qualquer")).toBe("");
  });

  it("lista de 1 ⇒ sempre esse valor", () => {
    expect(sortearValor("s", ["único"], "p1")).toBe("único");
    expect(sortearValor("s", ["único"], "p2")).toBe("único");
  });
});

describe("resolverVariaveis — mapa por pedido", () => {
  const lib: VariavelLib[] = [
    { slug: "saudacao", valores: ["Oi", "Olá", "E aí"] },
    { slug: "chamada", valores: ["Corre!", "Aproveite!"] },
    { slug: "vazia", valores: [] },
  ];

  it("resolve cada slug e é estável por id_pedido", () => {
    const m1 = resolverVariaveis(lib, "ped-1");
    const m2 = resolverVariaveis(lib, "ped-1");
    expect(m1.get("saudacao")).toBe(m2.get("saudacao"));
    expect(m1.get("chamada")).toBe(m2.get("chamada"));
    expect(lib[0]!.valores).toContain(m1.get("saudacao"));
  });

  it("variável de lista vazia resolve string vazia", () => {
    expect(resolverVariaveis(lib, "ped-1").get("vazia")).toBe("");
  });

  it("slug duplicado: o primeiro vence", () => {
    const dup: VariavelLib[] = [
      { slug: "x", valores: ["primeiro"] },
      { slug: "x", valores: ["segundo"] },
    ];
    expect(resolverVariaveis(dup, "p").get("x")).toBe("primeiro");
  });
});
