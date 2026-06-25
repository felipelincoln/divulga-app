// Parse PURO do ref de imagem (modo/bg) — o compositing real precisa de rede.

import { describe, expect, it } from "vitest";

import { parseImageRef } from "./thumbnail.js";

describe("parsearRefImagem", () => {
  it("sem sufixo → original, bg branco, url = o todo", () => {
    const url = "https://cf.shopee.com.br/file/abc123";
    expect(parseImageRef(url)).toEqual({ url, mode: "original", bg: "#ffffff" });
  });

  it("com sufixo paisagem → separa url + bg", () => {
    const url = "https://cf.shopee.com.br/file/abc123";
    const ref = `${url}#paisagem-1200x630;bg=#112233`;
    expect(parseImageRef(ref)).toEqual({ url, mode: "landscape", bg: "#112233" });
  });

  it("sufixo paisagem sem bg → default branco", () => {
    const url = "https://cf.shopee.com.br/file/x";
    const ref = `${url}#paisagem-1200x630;bg=`;
    expect(parseImageRef(ref)).toEqual({ url, mode: "landscape", bg: "#ffffff" });
  });
});
