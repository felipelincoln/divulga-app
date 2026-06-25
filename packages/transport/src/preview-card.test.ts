// A15 — NATIVE link preview in the card (no image compositor). Content assembly
// is PURE (buildCardContent): testable without a Baileys socket.

import { describe, expect, it } from "vitest";

import { buildCardContent, firstLink } from "./baileys.js";
import type { SendContent } from "@divulga/contracts";

function card(text: string, preview?: SendContent["preview"]): SendContent {
  return { type: "card", text, ...(preview ? { preview } : {}) };
}

describe("firstLink", () => {
  it("extracts the 1st http(s) URL from the text", () => {
    expect(firstLink("veja https://s.shopee.com.br/abc agora")).toBe(
      "https://s.shopee.com.br/abc",
    );
  });
  it("no link → undefined", () => {
    expect(firstLink("sem link aqui")).toBeUndefined();
  });
});

describe("buildCardContent — native preview", () => {
  it("with preview + link → manual linkPreview (canonical-url from the post link)", () => {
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
    // NEVER composes an image/hero — no jpegThumbnail (owner's decision).
    expect(out.linkPreview).not.toHaveProperty("jpegThumbnail");
  });

  it("honors the controls: title OFF (absent) → empty title, description kept", () => {
    const out = buildCardContent(
      card("https://x.com/p", { description: "R$ 10,00", image: "img://x" }),
    );
    expect(out.linkPreview?.title).toBe("");
    expect(out.linkPreview?.description).toBe("R$ 10,00");
  });

  it("no preview → plain text (no forced linkPreview)", () => {
    const out = buildCardContent(card("só texto https://x.com/p"));
    expect(out).toEqual({ text: "só texto https://x.com/p" });
    expect(out.linkPreview).toBeUndefined();
  });

  it("empty preview (all controls OFF) → plain text", () => {
    const out = buildCardContent(card("https://x.com/p", {}));
    expect(out.linkPreview).toBeUndefined();
  });

  it("no link in the text → plain text (no canonical-url)", () => {
    const out = buildCardContent(card("sem link", { title: "T", image: "i" }));
    expect(out.linkPreview).toBeUndefined();
  });
});
