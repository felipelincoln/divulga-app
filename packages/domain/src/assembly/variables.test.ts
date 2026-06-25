// ASSEMBLY §3 — deterministic draw of variables by id_pedido.

import { describe, expect, it } from "vitest";

import { resolveVariables, drawValue } from "./variables.js";
import type { VariableLib } from "./types.js";

describe("drawValue — determinism", () => {
  const values = ["A", "B", "C", "D"];

  it("same id_pedido ⇒ SAME value (stable across retries)", () => {
    const v1 = drawValue("saudacao", values, "pedido-xyz");
    const v2 = drawValue("saudacao", values, "pedido-xyz");
    expect(v1).toBe(v2);
  });

  it("different ids spread out (do not collapse into a single value)", () => {
    const chosen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      chosen.add(drawValue("saudacao", values, `pedido-${i}`));
    }
    // with 200 ids and 4 values, it should cover all 4.
    expect(chosen.size).toBe(4);
  });

  it("always picks a value from the list", () => {
    for (let i = 0; i < 50; i++) {
      expect(values).toContain(drawValue("s", values, `p-${i}`));
    }
  });

  it("slug goes into the hash: distinct variables do not correlate the index", () => {
    // they must not be ALWAYS equal for the same job.
    let differed = false;
    for (let i = 0; i < 50; i++) {
      const a = drawValue("saudacao", values, `p-${i}`);
      const b = drawValue("chamada", values, `p-${i}`);
      if (a !== b) differed = true;
    }
    expect(differed).toBe(true);
  });

  it("empty list ⇒ empty (never fails)", () => {
    expect(drawValue("s", [], "qualquer")).toBe("");
  });

  it("list of 1 ⇒ always that value", () => {
    expect(drawValue("s", ["único"], "p1")).toBe("único");
    expect(drawValue("s", ["único"], "p2")).toBe("único");
  });
});

describe("resolveVariables — map by order", () => {
  const lib: VariableLib[] = [
    { slug: "saudacao", values: ["Oi", "Olá", "E aí"] },
    { slug: "chamada", values: ["Corre!", "Aproveite!"] },
    { slug: "vazia", values: [] },
  ];

  it("resolves each slug and is stable per id_pedido", () => {
    const m1 = resolveVariables(lib, "ped-1");
    const m2 = resolveVariables(lib, "ped-1");
    expect(m1.get("saudacao")).toBe(m2.get("saudacao"));
    expect(m1.get("chamada")).toBe(m2.get("chamada"));
    expect(lib[0]!.values).toContain(m1.get("saudacao"));
  });

  it("empty-list variable resolves to empty string", () => {
    expect(resolveVariables(lib, "ped-1").get("vazia")).toBe("");
  });

  it("duplicate slug: the first one wins", () => {
    const dup: VariableLib[] = [
      { slug: "x", values: ["primeiro"] },
      { slug: "x", values: ["segundo"] },
    ];
    expect(resolveVariables(dup, "p").get("x")).toBe("primeiro");
  });
});
