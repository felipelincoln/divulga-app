// subId (alfanum, sem `-`/`_`, ≤50) + parse/reconstrução de URL canônica.

import { describe, expect, it } from "vitest";

import { bodyGenerateShortLink } from "./graphql.js";
import { assertSubIdValido, ShopeeError, SUBID_RE } from "./types.js";
import { extrairParCanonico, reconstruirLinkProduto, ehEncurtado } from "./url.js";

describe("assertSubIdValido", () => {
  it("aceita alfanumérico ≤50", () => {
    expect(() => assertSubIdValido("wf1a2b3c", "x")).not.toThrow();
    expect(SUBID_RE.test("A".repeat(50))).toBe(true);
  });
  it("rejeita hífen e underscore (Shopee erro 11001)", () => {
    expect(() => assertSubIdValido("a-b", "campanha")).toThrow(ShopeeError);
    expect(() => assertSubIdValido("a_b", "grupo")).toThrow(ShopeeError);
  });
  it("rejeita > 50 chars e vazio", () => {
    expect(() => assertSubIdValido("A".repeat(51), "x")).toThrow();
    expect(() => assertSubIdValido("", "x")).toThrow();
  });
});

describe("extrairParCanonico", () => {
  it("path /product/{shop}/{item}", () => {
    expect(extrairParCanonico("https://shopee.com.br/product/123/456")).toEqual({ shopId: 123n, itemId: 456n });
  });
  it("path /user/{shop}/{item}", () => {
    expect(extrairParCanonico("https://shopee.com.br/user/77/88")).toEqual({ shopId: 77n, itemId: 88n });
  });
  it("slug -i.{shop}.{item}", () => {
    expect(extrairParCanonico("https://shopee.com.br/Produto-legal-i.999.111")).toEqual({
      shopId: 999n,
      itemId: 111n,
    });
  });
  it("redirect de afiliado /{username}/{shop}/{item}", () => {
    expect(extrairParCanonico("https://shopee.com.br/joaoaff/12/34")).toEqual({ shopId: 12n, itemId: 34n });
  });
  it("link encurtado não extrai par (precisa seguir redirect)", () => {
    expect(extrairParCanonico("https://s.shopee.com.br/abc123")).toBeNull();
    expect(ehEncurtado("https://s.shopee.com.br/abc123")).toBe(true);
  });
});

describe("reconstruirLinkProduto", () => {
  it("link LIMPO do par canônico (NUNCA o originUrl colado)", () => {
    expect(reconstruirLinkProduto({ shopId: 1n, itemId: 2n })).toBe("https://shopee.com.br/product/1/2");
  });
});

describe("bodyGenerateShortLink", () => {
  it("usa subIds posicionais [campanha, grupo] e o originUrl limpo, INLINE", () => {
    const body = bodyGenerateShortLink("https://shopee.com.br/product/1/2", { campanha: "camp", grupo: "grp" });
    const parsed = JSON.parse(body);
    // inline (sem `variables`) — a Shopee BR rejeita `$input:GenerateShortLinkInput!`.
    expect(parsed.variables).toBeUndefined();
    expect(parsed.query).toContain('originUrl:"https://shopee.com.br/product/1/2"');
    expect(parsed.query).toContain('subIds:["camp","grp"]');
  });
});
