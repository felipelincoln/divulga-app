// VARIABLES — PURE unit tests (no DB). Pins the single source of truth in
// @divulga/contracts (variables.ts): name normalization, config validity, and the
// DETERMINISTIC value draw (same seed ⇒ same value; always one of the values; distinct
// names decorrelate; empty → ""). Plus the row→item mapping (shape.ts). The impure
// service ops are exercised by the integration path, not here.

import { describe, expect, it } from "vitest";
import {
  normalizeVariableName,
  validateVariableConfig,
  drawVariableValue,
  resolveVariables,
  type VariableConfig,
} from "@divulga/contracts";

import { rowToVariable, type VariableRow } from "./shape.js";

describe("normalizeVariableName", () => {
  it("trims, drops a leading $, lowercases", () => {
    expect(normalizeVariableName("  $CTA ")).toBe("cta");
    expect(normalizeVariableName("Saudacao")).toBe("saudacao");
  });
});

describe("validateVariableConfig", () => {
  it("requires a slug-safe name and ≥1 non-empty value", () => {
    expect(validateVariableConfig({ name: "cta", values: ["oi"] }).valid).toBe(true);
    expect(validateVariableConfig({ name: "1bad", values: ["x"] }).valid).toBe(false);
    expect(validateVariableConfig({ name: "cta", values: ["", "  "] }).valid).toBe(false);
    // normalized before validation → "$CTA" is valid
    expect(validateVariableConfig({ name: "$CTA", values: ["x"] }).valid).toBe(true);
  });
});

describe("drawVariableValue — deterministic by seed", () => {
  const vals = ["a", "b", "c", "d"];

  it("same (name, seed) → same value; empty list → ''", () => {
    expect(drawVariableValue("cta", vals, "job1")).toBe(drawVariableValue("cta", vals, "job1"));
    expect(drawVariableValue("cta", [], "job1")).toBe("");
  });

  it("the drawn value is always one of the values", () => {
    for (const seed of ["a", "b", "c", "x", "y", "z", "job42"]) {
      expect(vals).toContain(drawVariableValue("cta", vals, seed));
    }
  });

  it("distinct names decorrelate (over many seeds the draws differ)", () => {
    const a = Array.from({ length: 30 }, (_, i) => drawVariableValue("a", vals, String(i)));
    const b = Array.from({ length: 30 }, (_, i) => drawVariableValue("b", vals, String(i)));
    expect(a).not.toEqual(b);
  });
});

describe("resolveVariables", () => {
  it("builds a name→value map; first wins on duplicate name", () => {
    const vars: VariableConfig[] = [
      { name: "cta", values: ["compre"] },
      { name: "saud", values: ["oi", "olá"] },
      { name: "cta", values: ["IGNORADO"] },
    ];
    const map = resolveVariables(vars, "job1");
    expect(map.get("cta")).toBe("compre");
    expect(["oi", "olá"]).toContain(map.get("saud"));
    expect(map.size).toBe(2);
  });
});

describe("rowToVariable", () => {
  it("carries name + values", () => {
    const row: VariableRow = {
      id: "id1",
      name: "cta",
      values: ["a", "b"],
      archivedAt: null,
      createdAt: new Date("2026-06-28T00:00:00Z"),
      updatedAt: new Date("2026-06-28T00:00:00Z"),
    };
    const item = rowToVariable(row);
    expect(item.name).toBe("cta");
    expect(item.values).toEqual(["a", "b"]);
  });
});
