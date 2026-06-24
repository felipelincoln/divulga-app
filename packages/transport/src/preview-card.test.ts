// A15 — prévia NATIVA do link no card (sem compositor de imagem). A montagem do
// conteúdo é PURA (montarConteudoCard): testável sem socket Baileys.

import { describe, expect, it } from "vitest";

import { montarConteudoCard, primeiroLink } from "./baileys.js";
import type { SendContent } from "@divulga/contracts";

function card(texto: string, previa?: SendContent["previa"]): SendContent {
  return { tipo: "card", texto, ...(previa ? { previa } : {}) };
}

describe("primeiroLink", () => {
  it("extrai a 1ª URL http(s) do texto", () => {
    expect(primeiroLink("veja https://s.shopee.com.br/abc agora")).toBe(
      "https://s.shopee.com.br/abc",
    );
  });
  it("sem link → undefined", () => {
    expect(primeiroLink("sem link aqui")).toBeUndefined();
  });
});

describe("montarConteudoCard — prévia nativa", () => {
  it("com prévia + link → linkPreview manual (canonical-url do link do post)", () => {
    const out = montarConteudoCard(
      card("Oferta! https://r.divulga.app/r/camp/grp/tok", {
        titulo: "Fone Bluetooth",
        descricao: "R$ 99,00",
        imagem: "img://fone",
      }),
    );
    expect(out.linkPreview).toEqual({
      "canonical-url": "https://r.divulga.app/r/camp/grp/tok",
      "matched-text": "https://r.divulga.app/r/camp/grp/tok",
      title: "Fone Bluetooth",
      description: "R$ 99,00",
    });
    // NUNCA compõe imagem/hero — sem jpegThumbnail (decisão do dono).
    expect(out.linkPreview).not.toHaveProperty("jpegThumbnail");
  });

  it("honra os controles: título OFF (ausente) → title vazio, descrição mantida", () => {
    const out = montarConteudoCard(
      card("https://x.com/p", { descricao: "R$ 10,00", imagem: "img://x" }),
    );
    expect(out.linkPreview?.title).toBe("");
    expect(out.linkPreview?.description).toBe("R$ 10,00");
  });

  it("sem prévia → texto puro (sem linkPreview forçado)", () => {
    const out = montarConteudoCard(card("só texto https://x.com/p"));
    expect(out).toEqual({ text: "só texto https://x.com/p" });
    expect(out.linkPreview).toBeUndefined();
  });

  it("prévia vazia (todos os controles OFF) → texto puro", () => {
    const out = montarConteudoCard(card("https://x.com/p", {}));
    expect(out.linkPreview).toBeUndefined();
  });

  it("sem link no texto → texto puro (não há canonical-url)", () => {
    const out = montarConteudoCard(card("sem link", { titulo: "T", imagem: "i" }));
    expect(out.linkPreview).toBeUndefined();
  });
});
