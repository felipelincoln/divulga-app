// A15 — prévia NATIVA do link no card (sem compositor de imagem). A montagem do
// conteúdo é PURA (montarConteudoCard): testável sem socket Baileys.

import { describe, expect, it } from "vitest";

import { buildCardContent, firstLink } from "./baileys.js";
import type { SendContent } from "@divulga/contracts";

function card(text: string, preview?: SendContent["preview"]): SendContent {
  return { type: "card", text, ...(preview ? { preview } : {}) };
}

describe("primeiroLink", () => {
  it("extrai a 1ª URL http(s) do texto", () => {
    expect(firstLink("veja https://s.shopee.com.br/abc agora")).toBe(
      "https://s.shopee.com.br/abc",
    );
  });
  it("sem link → undefined", () => {
    expect(firstLink("sem link aqui")).toBeUndefined();
  });
});

describe("montarConteudoCard — prévia nativa", () => {
  it("com prévia + link → linkPreview manual (canonical-url do link do post)", () => {
    const out = buildCardContent(
      card("Oferta! https://r.divulga.app/r/camp/grp/tok", {
        title: "Fone Bluetooth",
        description: "R$ 99,00",
        image: "img://fone",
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
    const out = buildCardContent(
      card("https://x.com/p", { description: "R$ 10,00", image: "img://x" }),
    );
    expect(out.linkPreview?.title).toBe("");
    expect(out.linkPreview?.description).toBe("R$ 10,00");
  });

  it("sem prévia → texto puro (sem linkPreview forçado)", () => {
    const out = buildCardContent(card("só texto https://x.com/p"));
    expect(out).toEqual({ text: "só texto https://x.com/p" });
    expect(out.linkPreview).toBeUndefined();
  });

  it("prévia vazia (todos os controles OFF) → texto puro", () => {
    const out = buildCardContent(card("https://x.com/p", {}));
    expect(out.linkPreview).toBeUndefined();
  });

  it("sem link no texto → texto puro (não há canonical-url)", () => {
    const out = buildCardContent(card("sem link", { title: "T", image: "i" }));
    expect(out.linkPreview).toBeUndefined();
  });
});
