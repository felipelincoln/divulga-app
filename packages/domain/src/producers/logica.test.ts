// Lógica pura de producers: reação monotônica + extração de link. Sem DB.

import { describe, expect, it } from "vitest";

import { transicaoFanout } from "./link-status.js";
import { extrairLinkShopee } from "./ingestao.js";
import type { ProcessarLinkResultado } from "./tipos.js";

function res(p: Partial<ProcessarLinkResultado>): ProcessarLinkResultado {
  return {
    desfecho: "resolvido",
    gruposEsperados: 0,
    gruposDisparados: 0,
    gruposEmCooldown: 0,
    jaProcessado: false,
    ...p,
  };
}

describe("transicaoFanout (reação)", () => {
  it("todos os grupos disparados → ✅ concluido/check", () => {
    const t = transicaoFanout(res({ gruposEsperados: 3, gruposDisparados: 3 }));
    expect(t).toMatchObject({ status: "concluido", reacao: "check" });
  });

  it("parte disparou → ⚠️ parcial/warn", () => {
    const t = transicaoFanout(
      res({ gruposEsperados: 3, gruposDisparados: 1, gruposEmCooldown: 2 }),
    );
    expect(t).toMatchObject({ status: "parcial", reacao: "warn" });
  });

  it("link inválido → ❌ nao_disparou/x", () => {
    const t = transicaoFanout(res({ desfecho: "link_invalido" }));
    expect(t).toMatchObject({ status: "nao_disparou", reacao: "x" });
  });

  it("0 grupos esperados (sem cobertura) → ❌", () => {
    const t = transicaoFanout(res({ desfecho: "resolvido", gruposEsperados: 0 }));
    expect(t).toMatchObject({ status: "nao_disparou", reacao: "x" });
  });

  it("todos em cooldown → ⚠️ parcial/warn", () => {
    const t = transicaoFanout(
      res({ gruposEsperados: 2, gruposDisparados: 0, gruposEmCooldown: 2 }),
    );
    expect(t).toMatchObject({ status: "parcial", reacao: "warn" });
  });

  it("erro transitório → mantém ⌛ ampulheta", () => {
    const t = transicaoFanout(res({ desfecho: "erro_transitorio" }));
    expect(t).toMatchObject({ status: "recebido", reacao: "ampulheta" });
  });
});

describe("extrairLinkShopee", () => {
  it("extrai link longo de produto", () => {
    const texto = "olha que oferta https://shopee.com.br/product/123/456 corre!";
    expect(extrairLinkShopee(texto)).toBe("https://shopee.com.br/product/123/456");
  });

  it("extrai shortlink s.shopee.com.br", () => {
    expect(extrairLinkShopee("compra https://s.shopee.com.br/abc123")).toBe(
      "https://s.shopee.com.br/abc123",
    );
  });

  it("texto sem link → null", () => {
    expect(extrairLinkShopee("bom dia, sem link aqui")).toBeNull();
  });
});
