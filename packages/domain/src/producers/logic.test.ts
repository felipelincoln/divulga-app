// Lógica pura de producers: reação monotônica + extração de link. Sem DB.

import { describe, expect, it } from "vitest";

import { fanoutTransition } from "./link-status.js";
import { extractShopeeLink } from "./ingestion.js";
import type { ProcessLinkResult } from "./types.js";

function res(p: Partial<ProcessLinkResult>): ProcessLinkResult {
  return {
    outcome: "resolved",
    expectedGroups: 0,
    firedGroups: 0,
    groupsInCooldown: 0,
    alreadyProcessed: false,
    ...p,
  };
}

describe("transicaoFanout (reação)", () => {
  it("todos os grupos disparados → ✅ concluido/check", () => {
    const t = fanoutTransition(res({ expectedGroups: 3, firedGroups: 3 }));
    expect(t).toMatchObject({ status: "completed", reaction: "check" });
  });

  it("parte disparou → ⚠️ parcial/warn", () => {
    const t = fanoutTransition(
      res({ expectedGroups: 3, firedGroups: 1, groupsInCooldown: 2 }),
    );
    expect(t).toMatchObject({ status: "partial", reaction: "warn" });
  });

  it("link inválido → ❌ nao_disparou/x", () => {
    const t = fanoutTransition(res({ outcome: "link_invalid" }));
    expect(t).toMatchObject({ status: "not_blasted", reaction: "x" });
  });

  it("0 grupos esperados (sem cobertura) → ❌", () => {
    const t = fanoutTransition(res({ outcome: "resolved", expectedGroups: 0 }));
    expect(t).toMatchObject({ status: "not_blasted", reaction: "x" });
  });

  it("todos em cooldown → ⚠️ parcial/warn", () => {
    const t = fanoutTransition(
      res({ expectedGroups: 2, firedGroups: 0, groupsInCooldown: 2 }),
    );
    expect(t).toMatchObject({ status: "partial", reaction: "warn" });
  });

  it("erro transitório → mantém ⌛ ampulheta", () => {
    const t = fanoutTransition(res({ outcome: "transient_error" }));
    expect(t).toMatchObject({ status: "received", reaction: "hourglass" });
  });
});

describe("extrairLinkShopee", () => {
  it("extrai link longo de produto", () => {
    const text = "olha que oferta https://shopee.com.br/product/123/456 corre!";
    expect(extractShopeeLink(text)).toBe("https://shopee.com.br/product/123/456");
  });

  it("extrai shortlink s.shopee.com.br", () => {
    expect(extractShopeeLink("compra https://s.shopee.com.br/abc123")).toBe(
      "https://s.shopee.com.br/abc123",
    );
  });

  it("texto sem link → null", () => {
    expect(extractShopeeLink("bom dia, sem link aqui")).toBeNull();
  });
});
