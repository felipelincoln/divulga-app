// ASSEMBLY §4–§5 — buildPost orchestrator (Post, preview, degraded, determinism).

import { describe, expect, it } from "vitest";

import { buildPost } from "./assemble.js";
import {
  PREVIEW_DEFAULT,
  InvalidProductError,
  MalformedTemplateError,
  type AssemblyInput,
  type CanonicalProduct,
} from "./types.js";

const PRODUCT: CanonicalProduct = {
  shopId: 100n,
  itemId: 200n,
  name: "Fone Bluetooth",
  price: 99,
  safeImage: "img://fone",
  degraded: false,
};

const TPL_FROM_TO =
  "$saudacao\n*$nome_produto*\n{{cupom}}De: ~$preco~\nPor: *$preco_com_cupom* 🎟️ $cupom{{/cupom}}{{^cupom}}Por: *$preco*{{/cupom}}\n$link_produto";

function makeInput(over: Partial<AssemblyInput> = {}): AssemblyInput {
  return {
    jobId: "ped-1",
    product: PRODUCT,
    link: "https://x.short/abc",
    template: { body: TPL_FROM_TO, version: 3 },
    variables: [{ slug: "saudacao", values: ["Oi!"] }],
    coupon: null,
    preview: PREVIEW_DEFAULT,
    mode: "card",
    ...over,
  };
}

describe("De/Por com cupom e tachado", () => {
  it("COM cupom: De ~R$99~ / Por *R$66* 🎟️ CODE", () => {
    const { post, templateVersion } = buildPost(
      makeInput({
        coupon: {
          type: "fixed_reais",
          value: 33,
          discountCap: null,
          code: "ACHADINHO",
          shopIdRestriction: null,
          minPurchase: null,
          validFrom: null,
          validUntil: null,
          active: true,
        },
      }),
    );
    expect(templateVersion).toBe(3);
    expect(post.text).toContain("De: ~R$ 99,00~");
    expect(post.text).toContain("Por: *R$ 66,00* 🎟️ ACHADINHO");
    expect(post.text).toContain("Oi!");
    expect(post.text).toContain("*Fone Bluetooth*");
    expect(post.text).toContain("https://x.short/abc");
  });

  it("SEM cupom: bloco cupom some, mostra só Por: *R$99*", () => {
    const { post } = buildPost(makeInput({ coupon: null }));
    expect(post.text).toContain("Por: *R$ 99,00*");
    expect(post.text).not.toContain("De:");
    expect(post.text).not.toContain("🎟️");
  });

  it("cupom inaplicável (vencido) degrada gracioso: cai no ramo {{^cupom}}", () => {
    const { post } = buildPost(
      makeInput({
        coupon: {
          type: "fixed_reais",
          value: 10,
          discountCap: null,
          code: "VELHO",
          shopIdRestriction: null,
          minPurchase: null,
          validFrom: null,
          validUntil: new Date("2020-01-01"),
          active: true,
        },
      }),
      new Date("2026-06-23"),
    );
    expect(post.text).toContain("Por: *R$ 99,00*");
    expect(post.text).not.toContain("VELHO");
  });
});

describe("prévia do card conforme controles", () => {
  it("default (título on/descrição on/original): título=nome, descrição=preço, imagem original", () => {
    const { post } = buildPost(makeInput());
    expect(post.type).toBe("card");
    expect(post.preview?.title).toBe("Fone Bluetooth");
    expect(post.preview?.description).toBe("R$ 99,00");
    expect(post.preview?.image).toBe("img://fone");
  });

  it("título off / descrição off: prévia omite ambos", () => {
    const { post } = buildPost(
      makeInput({ preview: { ...PREVIEW_DEFAULT, title: false, description: false } }),
    );
    expect(post.preview?.title).toBeUndefined();
    expect(post.preview?.description).toBeUndefined();
    expect(post.preview?.image).toBe("img://fone");
  });

  it("paisagem: imagem vira quadro 1200×630 com cor de fundo", () => {
    const { post } = buildPost(
      makeInput({ preview: { ...PREVIEW_DEFAULT, image: "landscape", backgroundColor: "#000000" } }),
    );
    expect(post.preview?.image).toContain("paisagem-1200x630");
    expect(post.preview?.image).toContain("bg=#000000");
  });

  it("descrição usa o preço COM cupom quando há cupom", () => {
    const { post } = buildPost(
      makeInput({
        coupon: {
          type: "fixed_reais",
          value: 33,
          discountCap: null,
          code: "C",
          shopIdRestriction: null,
          minPurchase: null,
          validFrom: null,
          validUntil: null,
          active: true,
        },
      }),
    );
    expect(post.preview?.description).toBe("R$ 66,00");
  });

  it("sem imagem do produto → sem card (previa ausente)", () => {
    const { post } = buildPost(makeInput({ product: { ...PRODUCT, safeImage: null } }));
    expect(post.preview).toBeUndefined();
  });
});

describe("modo mídia", () => {
  it("modo midia: tipo=midia, imagem real como mídia com caption", () => {
    const { post } = buildPost(makeInput({ mode: "media" }));
    expect(post.type).toBe("media");
    expect(post.media?.ref).toBe("img://fone");
    expect(post.media?.type).toBe("imagem");
    expect(post.preview).toBeUndefined();
  });
});

describe("ramo degradado — recusa montar", () => {
  it("link vazio → ProdutoInvalidoError (não renderiza link vazio)", () => {
    expect(() => buildPost(makeInput({ link: "" }))).toThrow(InvalidProductError);
    expect(() => buildPost(makeInput({ link: "   " }))).toThrow(InvalidProductError);
  });

  it("template mal-formado → TemplateMalFormadoError", () => {
    expect(() => buildPost(makeInput({ template: { body: "{{cupom}}x", version: 1 } }))).toThrow(
      MalformedTemplateError,
    );
  });

  it("produto degradado NÃO é recusado — monta (card genérico)", () => {
    const { post } = buildPost(
      makeInput({ product: { ...PRODUCT, degraded: true, name: null, price: null } }),
    );
    expect(post.text).toContain("https://x.short/abc");
    // no price → the {{^cupom}} block shows "Por: *$preco*" with an empty price
    expect(post.text).toContain("Por: **");
  });
});

describe("determinismo por id_pedido", () => {
  it("mesmo id_pedido ⇒ MESMO Post (texto idêntico)", () => {
    const e = makeInput({
      variables: [{ slug: "saudacao", values: ["A", "B", "C", "D", "E"] }],
    });
    const a = buildPost(e);
    const b = buildPost(e);
    expect(a.post.text).toBe(b.post.text);
  });

  it("ids diferentes podem variar a saudação sorteada", () => {
    const vars = [{ slug: "saudacao", values: ["A", "B", "C", "D", "E"] }];
    const texts = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const { post } = buildPost(makeInput({ jobId: `ped-${i}`, variables: vars }));
      texts.add(post.text.split("\n")[0]!); // 1st line = $saudacao
    }
    expect(texts.size).toBeGreaterThan(1);
  });
});
