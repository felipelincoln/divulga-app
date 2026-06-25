// Pure producers logic: monotonic reaction + link extraction. No DB.

import { describe, expect, it } from "vitest";

import { fanoutTransition } from "./link-status.js";
import { extractShopeeLink } from "./ingestion.js";
import type { ProcessLinkResult } from "./types.js";

function res(p: Partial<ProcessLinkResult>): ProcessLinkResult {
  return {
    outcome: "resolved",
    targetGroups: [],
    expectedGroups: 0,
    firedGroups: 0,
    groupsInCooldown: 0,
    alreadyProcessed: false,
    ...p,
  };
}

describe("fanoutTransition (reaction)", () => {
  it("all groups blasted → ✅ completed/check", () => {
    const t = fanoutTransition(res({ expectedGroups: 3, firedGroups: 3 }));
    expect(t).toMatchObject({ status: "completed", reaction: "check" });
  });

  it("some blasted → ⚠️ partial/warn", () => {
    const t = fanoutTransition(
      res({ expectedGroups: 3, firedGroups: 1, groupsInCooldown: 2 }),
    );
    expect(t).toMatchObject({ status: "partial", reaction: "warn" });
  });

  it("invalid link → ❌ not_blasted/x", () => {
    const t = fanoutTransition(res({ outcome: "link_invalid" }));
    expect(t).toMatchObject({ status: "not_blasted", reaction: "x" });
  });

  it("0 expected groups (no coverage) → ❌", () => {
    const t = fanoutTransition(res({ outcome: "resolved", expectedGroups: 0 }));
    expect(t).toMatchObject({ status: "not_blasted", reaction: "x" });
  });

  it("all in cooldown → ⚠️ partial/warn", () => {
    const t = fanoutTransition(
      res({ expectedGroups: 2, firedGroups: 0, groupsInCooldown: 2 }),
    );
    expect(t).toMatchObject({ status: "partial", reaction: "warn" });
  });

  it("transient error → keeps ⌛ hourglass", () => {
    const t = fanoutTransition(res({ outcome: "transient_error" }));
    expect(t).toMatchObject({ status: "received", reaction: "hourglass" });
  });
});

describe("extractShopeeLink", () => {
  it("extracts a long product link", () => {
    const text = "olha que oferta https://shopee.com.br/product/123/456 corre!";
    expect(extractShopeeLink(text)).toBe("https://shopee.com.br/product/123/456");
  });

  it("extracts s.shopee.com.br shortlink", () => {
    expect(extractShopeeLink("compra https://s.shopee.com.br/abc123")).toBe(
      "https://s.shopee.com.br/abc123",
    );
  });

  it("text without a link → null", () => {
    expect(extractShopeeLink("bom dia, sem link aqui")).toBeNull();
  });
});
