// MONTAGEM §4–§5 — orquestrador montarPost (Post, prévia, degradado, determinismo).

import { describe, expect, it } from "vitest";

import { montarPost } from "./montar.js";
import {
  PREVIEW_DEFAULT,
  ProdutoInvalidoError,
  TemplateMalFormadoError,
  type MontagemEntrada,
  type ProdutoCanonico,
} from "./tipos.js";

const PRODUTO: ProdutoCanonico = {
  shopId: 100n,
  itemId: 200n,
  nome: "Fone Bluetooth",
  preco: 99,
  imagemSegura: "img://fone",
  degradado: false,
};

const TPL_DE_POR =
  "$saudacao\n*$nome_produto*\n{{cupom}}De: ~$preco~\nPor: *$preco_com_cupom* 🎟️ $cupom{{/cupom}}{{^cupom}}Por: *$preco*{{/cupom}}\n$link_produto";

function entrada(over: Partial<MontagemEntrada> = {}): MontagemEntrada {
  return {
    idPedido: "ped-1",
    produto: PRODUTO,
    link: "https://x.short/abc",
    template: { corpo: TPL_DE_POR, version: 3 },
    variaveis: [{ slug: "saudacao", valores: ["Oi!"] }],
    cupom: null,
    preview: PREVIEW_DEFAULT,
    modo: "card",
    ...over,
  };
}

describe("De/Por com cupom e tachado", () => {
  it("COM cupom: De ~R$99~ / Por *R$66* 🎟️ CODE", () => {
    const { post, templateVersion } = montarPost(
      entrada({
        cupom: {
          tipo: "fixo_reais",
          valor: 33,
          tetoDesconto: null,
          codigo: "ACHADINHO",
          shopIdRestricao: null,
          minimoCompra: null,
          validadeInicio: null,
          validadeFim: null,
          ativo: true,
        },
      }),
    );
    expect(templateVersion).toBe(3);
    expect(post.texto).toContain("De: ~R$ 99,00~");
    expect(post.texto).toContain("Por: *R$ 66,00* 🎟️ ACHADINHO");
    expect(post.texto).toContain("Oi!");
    expect(post.texto).toContain("*Fone Bluetooth*");
    expect(post.texto).toContain("https://x.short/abc");
  });

  it("SEM cupom: bloco cupom some, mostra só Por: *R$99*", () => {
    const { post } = montarPost(entrada({ cupom: null }));
    expect(post.texto).toContain("Por: *R$ 99,00*");
    expect(post.texto).not.toContain("De:");
    expect(post.texto).not.toContain("🎟️");
  });

  it("cupom inaplicável (vencido) degrada gracioso: cai no ramo {{^cupom}}", () => {
    const { post } = montarPost(
      entrada({
        cupom: {
          tipo: "fixo_reais",
          valor: 10,
          tetoDesconto: null,
          codigo: "VELHO",
          shopIdRestricao: null,
          minimoCompra: null,
          validadeInicio: null,
          validadeFim: new Date("2020-01-01"),
          ativo: true,
        },
      }),
      new Date("2026-06-23"),
    );
    expect(post.texto).toContain("Por: *R$ 99,00*");
    expect(post.texto).not.toContain("VELHO");
  });
});

describe("prévia do card conforme controles", () => {
  it("default (título on/descrição on/original): título=nome, descrição=preço, imagem original", () => {
    const { post } = montarPost(entrada());
    expect(post.tipo).toBe("card");
    expect(post.previa?.titulo).toBe("Fone Bluetooth");
    expect(post.previa?.descricao).toBe("R$ 99,00");
    expect(post.previa?.imagem).toBe("img://fone");
  });

  it("título off / descrição off: prévia omite ambos", () => {
    const { post } = montarPost(
      entrada({ preview: { ...PREVIEW_DEFAULT, titulo: false, descricao: false } }),
    );
    expect(post.previa?.titulo).toBeUndefined();
    expect(post.previa?.descricao).toBeUndefined();
    expect(post.previa?.imagem).toBe("img://fone");
  });

  it("paisagem: imagem vira quadro 1200×630 com cor de fundo", () => {
    const { post } = montarPost(
      entrada({ preview: { ...PREVIEW_DEFAULT, imagem: "paisagem", corFundo: "#000000" } }),
    );
    expect(post.previa?.imagem).toContain("paisagem-1200x630");
    expect(post.previa?.imagem).toContain("bg=#000000");
  });

  it("descrição usa o preço COM cupom quando há cupom", () => {
    const { post } = montarPost(
      entrada({
        cupom: {
          tipo: "fixo_reais",
          valor: 33,
          tetoDesconto: null,
          codigo: "C",
          shopIdRestricao: null,
          minimoCompra: null,
          validadeInicio: null,
          validadeFim: null,
          ativo: true,
        },
      }),
    );
    expect(post.previa?.descricao).toBe("R$ 66,00");
  });

  it("sem imagem do produto → sem card (previa ausente)", () => {
    const { post } = montarPost(entrada({ produto: { ...PRODUTO, imagemSegura: null } }));
    expect(post.previa).toBeUndefined();
  });
});

describe("modo mídia", () => {
  it("modo midia: tipo=midia, imagem real como mídia com caption", () => {
    const { post } = montarPost(entrada({ modo: "midia" }));
    expect(post.tipo).toBe("midia");
    expect(post.midia?.ref).toBe("img://fone");
    expect(post.midia?.tipo).toBe("imagem");
    expect(post.previa).toBeUndefined();
  });
});

describe("ramo degradado — recusa montar", () => {
  it("link vazio → ProdutoInvalidoError (não renderiza link vazio)", () => {
    expect(() => montarPost(entrada({ link: "" }))).toThrow(ProdutoInvalidoError);
    expect(() => montarPost(entrada({ link: "   " }))).toThrow(ProdutoInvalidoError);
  });

  it("template mal-formado → TemplateMalFormadoError", () => {
    expect(() => montarPost(entrada({ template: { corpo: "{{cupom}}x", version: 1 } }))).toThrow(
      TemplateMalFormadoError,
    );
  });

  it("produto degradado NÃO é recusado — monta (card genérico)", () => {
    const { post } = montarPost(
      entrada({ produto: { ...PRODUTO, degradado: true, nome: null, preco: null } }),
    );
    expect(post.texto).toContain("https://x.short/abc");
    // sem preço → bloco {{^cupom}} mostra "Por: *$preco*" com preço vazio
    expect(post.texto).toContain("Por: **");
  });
});

describe("determinismo por id_pedido", () => {
  it("mesmo id_pedido ⇒ MESMO Post (texto idêntico)", () => {
    const e = entrada({
      variaveis: [{ slug: "saudacao", valores: ["A", "B", "C", "D", "E"] }],
    });
    const a = montarPost(e);
    const b = montarPost(e);
    expect(a.post.texto).toBe(b.post.texto);
  });

  it("ids diferentes podem variar a saudação sorteada", () => {
    const vars = [{ slug: "saudacao", valores: ["A", "B", "C", "D", "E"] }];
    const textos = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const { post } = montarPost(entrada({ idPedido: `ped-${i}`, variaveis: vars }));
      textos.add(post.texto.split("\n")[0]!); // 1ª linha = $saudacao
    }
    expect(textos.size).toBeGreaterThan(1);
  });
});
