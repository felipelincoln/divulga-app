// PURE parse of the image ref (mode/bg) — real compositing needs the network.

import { describe, expect, it } from "vitest";

import { parseImageRef } from "./thumbnail.js";

describe("parseImageRef", () => {
  it("no suffix → original, white bg, url = the whole thing", () => {
    const url = "https://cf.shopee.com.br/file/abc123";
    expect(parseImageRef(url)).toEqual({ url, mode: "original", bg: "#ffffff" });
  });

  it("with landscape suffix → splits url + bg", () => {
    const url = "https://cf.shopee.com.br/file/abc123";
    const ref = `${url}#paisagem-1200x630;bg=#112233`;
    expect(parseImageRef(ref)).toEqual({ url, mode: "landscape", bg: "#112233" });
  });

  it("landscape suffix without bg → defaults to white", () => {
    const url = "https://cf.shopee.com.br/file/x";
    const ref = `${url}#paisagem-1200x630;bg=`;
    expect(parseImageRef(ref)).toEqual({ url, mode: "landscape", bg: "#ffffff" });
  });
});
