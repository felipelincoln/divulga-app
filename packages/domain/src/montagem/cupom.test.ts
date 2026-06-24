// MONTAGEM §2 — engine de cupom (matemática + elegibilidade).

import { describe, expect, it } from "vitest";

import { aplicarCupom } from "./cupom.js";
import type { Cupom, ProdutoCanonico } from "./tipos.js";

const PRODUTO: ProdutoCanonico = {
  shopId: 100n,
  itemId: 200n,
  nome: "Fone",
  preco: 100,
  imagemSegura: "img://x",
  degradado: false,
};

const baseCupom: Cupom = {
  tipo: "percentual",
  valor: 30,
  tetoDesconto: 50,
  codigo: "ACHADINHO",
  shopIdRestricao: null,
  minimoCompra: null,
  validadeInicio: null,
  validadeFim: null,
  ativo: true,
};

describe("percentual + teto", () => {
  it("aplica 30% sobre R$100 = R$70 (abaixo do teto)", () => {
    const r = aplicarCupom(PRODUTO, { ...baseCupom, valor: 30, tetoDesconto: 50 });
    expect(r.aplicavel).toBe(true);
    if (r.aplicavel) {
      expect(r.precoComCupom).toBe(70);
      expect(r.desconto).toBe(30);
    }
  });

  it("limita o desconto ao TETO (50% de 100 = 50, mas teto 20 → preço 80)", () => {
    const r = aplicarCupom(PRODUTO, { ...baseCupom, valor: 50, tetoDesconto: 20 });
    expect(r.aplicavel).toBe(true);
    if (r.aplicavel) expect(r.precoComCupom).toBe(80);
  });

  it("percentual SEM teto → não entra (teto obrigatório)", () => {
    const r = aplicarCupom(PRODUTO, { ...baseCupom, tetoDesconto: null });
    expect(r.aplicavel).toBe(false);
  });

  it("teto 0 → desconto efetivo zero → não entra", () => {
    const r = aplicarCupom(PRODUTO, { ...baseCupom, valor: 50, tetoDesconto: 0 });
    expect(r.aplicavel).toBe(false);
  });
});

describe("fixo em reais", () => {
  it("desconto fixo R$25 sobre R$100 = R$75", () => {
    const r = aplicarCupom(PRODUTO, {
      ...baseCupom,
      tipo: "fixo_reais",
      valor: 25,
      tetoDesconto: null,
    });
    expect(r.aplicavel).toBe(true);
    if (r.aplicavel) expect(r.precoComCupom).toBe(75);
  });

  it("fixo ≥ preço → não entra (sem De/Por sem economia)", () => {
    const r = aplicarCupom(PRODUTO, {
      ...baseCupom,
      tipo: "fixo_reais",
      valor: 100,
      tetoDesconto: null,
    });
    expect(r.aplicavel).toBe(false);
  });

  it("nunca negativo: fixo > preço bloqueia em vez de virar negativo", () => {
    const r = aplicarCupom(PRODUTO, {
      ...baseCupom,
      tipo: "fixo_reais",
      valor: 999,
      tetoDesconto: null,
    });
    expect(r.aplicavel).toBe(false);
  });
});

describe("elegibilidade (casa antes de aplicar)", () => {
  it("cupom inativo não entra", () => {
    expect(aplicarCupom(PRODUTO, { ...baseCupom, ativo: false }).aplicavel).toBe(false);
  });

  it("produto sem preço não calcula desconto", () => {
    expect(aplicarCupom({ ...PRODUTO, preco: null }, baseCupom).aplicavel).toBe(false);
  });

  it("restrição de loja: shopId diferente → não entra", () => {
    expect(aplicarCupom(PRODUTO, { ...baseCupom, shopIdRestricao: 999n }).aplicavel).toBe(false);
  });

  it("restrição de loja: shopId igual → entra", () => {
    expect(aplicarCupom(PRODUTO, { ...baseCupom, shopIdRestricao: 100n }).aplicavel).toBe(true);
  });

  it("mínimo de compra não alcançado → não entra", () => {
    expect(aplicarCupom(PRODUTO, { ...baseCupom, minimoCompra: 200 }).aplicavel).toBe(false);
  });

  it("validade: vencido não entra", () => {
    const r = aplicarCupom(
      PRODUTO,
      { ...baseCupom, validadeFim: new Date("2020-01-01") },
      new Date("2026-06-23"),
    );
    expect(r.aplicavel).toBe(false);
  });

  it("validade: antes do início não entra", () => {
    const r = aplicarCupom(
      PRODUTO,
      { ...baseCupom, validadeInicio: new Date("2030-01-01") },
      new Date("2026-06-23"),
    );
    expect(r.aplicavel).toBe(false);
  });

  it("validade: dentro da janela entra", () => {
    const r = aplicarCupom(
      PRODUTO,
      {
        ...baseCupom,
        validadeInicio: new Date("2026-01-01"),
        validadeFim: new Date("2026-12-31"),
      },
      new Date("2026-06-23"),
    );
    expect(r.aplicavel).toBe(true);
  });

  it("cupom ausente → não entra", () => {
    expect(aplicarCupom(PRODUTO, null).aplicavel).toBe(false);
    expect(aplicarCupom(PRODUTO, undefined).aplicavel).toBe(false);
  });
});

describe("arredondamento (centavos)", () => {
  it("33% de 99.90 com teto alto = 66.93", () => {
    const r = aplicarCupom(
      { ...PRODUTO, preco: 99.9 },
      { ...baseCupom, valor: 33, tetoDesconto: 100 },
    );
    expect(r.aplicavel).toBe(true);
    // 99.90 * 0.33 = 32.967 → desconto 32.97 → preço 66.93
    if (r.aplicavel) expect(r.precoComCupom).toBe(66.93);
  });
});
