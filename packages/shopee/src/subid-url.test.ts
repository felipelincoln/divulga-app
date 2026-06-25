// subId (alphanum, no `-`/`_`, ≤50) + canonical URL parse/reconstruction.

import { describe, expect, it } from "vitest";

import { bodyGenerateShortLink } from "./graphql.js";
import { assertSubIdValid, ShopeeError, SUBID_RE } from "./types.js";
import { extractCanonicalPair, rebuildProductLink, isShortlink } from "./url.js";

describe("assertSubIdValid", () => {
  it("accepts alphanumeric ≤50", () => {
    expect(() => assertSubIdValid("wf1a2b3c", "x")).not.toThrow();
    expect(SUBID_RE.test("A".repeat(50))).toBe(true);
  });
  it("rejects hyphen and underscore (Shopee error 11001)", () => {
    expect(() => assertSubIdValid("a-b", "campaign")).toThrow(ShopeeError);
    expect(() => assertSubIdValid("a_b", "group")).toThrow(ShopeeError);
  });
  it("rejects > 50 chars and empty", () => {
    expect(() => assertSubIdValid("A".repeat(51), "x")).toThrow();
    expect(() => assertSubIdValid("", "x")).toThrow();
  });
});

describe("extractCanonicalPair", () => {
  it("path /product/{shop}/{item}", () => {
    expect(extractCanonicalPair("https://shopee.com.br/product/123/456")).toEqual({ shopId: 123n, itemId: 456n });
  });
  it("path /user/{shop}/{item}", () => {
    expect(extractCanonicalPair("https://shopee.com.br/user/77/88")).toEqual({ shopId: 77n, itemId: 88n });
  });
  it("slug -i.{shop}.{item}", () => {
    expect(extractCanonicalPair("https://shopee.com.br/Produto-legal-i.999.111")).toEqual({
      shopId: 999n,
      itemId: 111n,
    });
  });
  it("affiliate redirect /{username}/{shop}/{item}", () => {
    expect(extractCanonicalPair("https://shopee.com.br/joaoaff/12/34")).toEqual({ shopId: 12n, itemId: 34n });
  });
  it("shortened link does not extract a pair (must follow the redirect)", () => {
    expect(extractCanonicalPair("https://s.shopee.com.br/abc123")).toBeNull();
    expect(isShortlink("https://s.shopee.com.br/abc123")).toBe(true);
  });
});

describe("rebuildProductLink", () => {
  it("CLEAN link from the canonical pair (NEVER the pasted originUrl)", () => {
    expect(rebuildProductLink({ shopId: 1n, itemId: 2n })).toBe("https://shopee.com.br/product/1/2");
  });
});

describe("bodyGenerateShortLink", () => {
  it("uses positional subIds [campaign, group] and the clean originUrl, INLINE", () => {
    const body = bodyGenerateShortLink("https://shopee.com.br/product/1/2", { campaign: "camp", group: "grp" });
    const parsed = JSON.parse(body);
    // inline (no `variables`) — Shopee BR rejects `$input:GenerateShortLinkInput!`.
    expect(parsed.variables).toBeUndefined();
    expect(parsed.query).toContain('originUrl:"https://shopee.com.br/product/1/2"');
    expect(parsed.query).toContain('subIds:["camp","grp"]');
  });
});
