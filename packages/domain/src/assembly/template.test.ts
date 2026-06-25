// ASSEMBLY §1 — template parser + render (blocks, tags, hermeticity).

import { describe, expect, it } from "vitest";

import { parseTemplate, validateTemplate } from "./template-parse.js";
import { renderTemplate, type Environment } from "./template-render.js";
import { MalformedTemplateError } from "./types.js";

// simple environment from a map.
const envFrom = (m: Record<string, string>): Environment => (slug) => m[slug];

function render(body: string, m: Record<string, string>): string {
  return renderTemplate(parseTemplate(body), envFrom(m));
}

describe("parse + render — simple tags", () => {
  it("replaces tag with value", () => {
    expect(render("Olá $nome!", { nome: "Mundo" })).toBe("Olá Mundo!");
  });

  it("missing tag resolves to EMPTY", () => {
    expect(render("[$nome]", {})).toBe("[]");
  });

  it("unknown tag resolves to empty (without breaking surrounding text)", () => {
    expect(render("a$fooz", {})).toBe("a"); // $fooz consumed as a tag → empty; nothing after
    expect(render("a $foo z", {})).toBe("a  z");
  });
});

describe("conditional blocks {{cupom}} / {{^cupom}}", () => {
  const tpl =
    "{{cupom}}De: ~$preco~\nPor: *$preco_com_cupom* 🎟️ $cupom{{/cupom}}{{^cupom}}Por: *$preco*{{/cupom}}";

  it("WITH coupon: renders the positive block (De/Por)", () => {
    const out = render(tpl, {
      cupom: "ACHADINHO",
      preco: "R$ 99,00",
      preco_com_cupom: "R$ 66,00",
    });
    expect(out).toBe("De: ~R$ 99,00~\nPor: *R$ 66,00* 🎟️ ACHADINHO");
  });

  it("WITHOUT coupon: renders the negative block, drops the whole positive one", () => {
    const out = render(tpl, { preco: "R$ 99,00" });
    expect(out).toBe("Por: *R$ 99,00*");
  });

  it("positive block drops entirely (literal text + tags inside) when empty", () => {
    expect(render("X{{cupom}}qualquer $preco coisa{{/cupom}}Y", { preco: "R$ 10" })).toBe("XY");
  });

  it("{{^tag}} is the inverse — appears only when there is NO value", () => {
    expect(render("{{^cupom}}sem cupom{{/cupom}}", {})).toBe("sem cupom");
    expect(render("{{^cupom}}sem cupom{{/cupom}}", { cupom: "X" })).toBe("");
  });

  it("predicate holds for any tag (e.g. {{preco}})", () => {
    expect(render("{{preco}}tem preço{{/preco}}", { preco: "R$ 5" })).toBe("tem preço");
    expect(render("{{preco}}tem preço{{/preco}}", {})).toBe("");
  });

  it("nested blocks resolve inside-out", () => {
    const t = "{{a}}A{{b}}B{{/b}}{{/a}}";
    expect(render(t, { a: "1", b: "1" })).toBe("AB");
    expect(render(t, { a: "1" })).toBe("A");
    expect(render(t, { b: "1" })).toBe("");
  });
});

describe("hermeticity — value never re-parsed", () => {
  it("$ inside a value comes out as text, does not reopen a tag", () => {
    expect(render("$nome", { nome: "$preco" })).toBe("$preco");
  });

  it("{{ inside a value does not reopen a block", () => {
    expect(render("$nome", { nome: "{{cupom}}X{{/cupom}}" })).toBe("{{cupom}}X{{/cupom}}");
  });

  it("product name with $ and {{ passes through literal", () => {
    const out = render("Produto: $nome_produto", {
      nome_produto: "Cabo $USB {{50% off}}",
    });
    expect(out).toBe("Produto: Cabo $USB {{50% off}}");
  });
});

describe("balance validation", () => {
  it("rejects {{cupom}} without a close", () => {
    expect(() => parseTemplate("{{cupom}}oi")).toThrow(MalformedTemplateError);
  });

  it("rejects orphan {{/cupom}}", () => {
    expect(() => parseTemplate("oi{{/cupom}}")).toThrow(MalformedTemplateError);
  });

  it("rejects a close that does not match the open slug", () => {
    expect(() => parseTemplate("{{a}}x{{/b}}")).toThrow(MalformedTemplateError);
  });

  it("accepts a balanced template (positive + negative)", () => {
    expect(validateTemplate("{{a}}x{{/a}}{{^a}}y{{/a}}")).toEqual({ valid: true });
  });

  it("validateTemplate returns a reason instead of throwing", () => {
    const r = validateTemplate("{{a}}x");
    expect(r.valid).toBe(false);
    if (!r.valid) expect(r.reason).toContain("sem fecho");
  });
});
