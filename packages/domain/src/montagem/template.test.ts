// MONTAGEM §1 — parser + render do template (blocos, tags, hermeticidade).

import { describe, expect, it } from "vitest";

import { parseTemplate, validarTemplate } from "./template-parse.js";
import { renderTemplate, type Ambiente } from "./template-render.js";
import { TemplateMalFormadoError } from "./tipos.js";

// ambiente simples a partir de um mapa.
const ambDe = (m: Record<string, string>): Ambiente => (slug) => m[slug];

function render(corpo: string, m: Record<string, string>): string {
  return renderTemplate(parseTemplate(corpo), ambDe(m));
}

describe("parse + render — tags simples", () => {
  it("substitui tag por valor", () => {
    expect(render("Olá $nome!", { nome: "Mundo" })).toBe("Olá Mundo!");
  });

  it("tag ausente resolve VAZIO", () => {
    expect(render("[$nome]", {})).toBe("[]");
  });

  it("tag desconhecida resolve vazio (sem quebrar texto em volta)", () => {
    expect(render("a$fooz", {})).toBe("a"); // $fooz consumido como tag → vazio; nada após
    expect(render("a $foo z", {})).toBe("a  z");
  });
});

describe("blocos condicionais {{cupom}} / {{^cupom}}", () => {
  const tpl =
    "{{cupom}}De: ~$preco~\nPor: *$preco_com_cupom* 🎟️ $cupom{{/cupom}}{{^cupom}}Por: *$preco*{{/cupom}}";

  it("COM cupom: renderiza o bloco positivo (De/Por)", () => {
    const out = render(tpl, {
      cupom: "ACHADINHO",
      preco: "R$ 99,00",
      preco_com_cupom: "R$ 66,00",
    });
    expect(out).toBe("De: ~R$ 99,00~\nPor: *R$ 66,00* 🎟️ ACHADINHO");
  });

  it("SEM cupom: renderiza o bloco negativo, some o positivo inteiro", () => {
    const out = render(tpl, { preco: "R$ 99,00" });
    expect(out).toBe("Por: *R$ 99,00*");
  });

  it("bloco positivo some inteiro (texto literal + tags lá dentro) quando vazio", () => {
    expect(render("X{{cupom}}qualquer $preco coisa{{/cupom}}Y", { preco: "R$ 10" })).toBe("XY");
  });

  it("{{^tag}} é o inverso — aparece só quando NÃO há valor", () => {
    expect(render("{{^cupom}}sem cupom{{/cupom}}", {})).toBe("sem cupom");
    expect(render("{{^cupom}}sem cupom{{/cupom}}", { cupom: "X" })).toBe("");
  });

  it("predicado vale p/ qualquer tag (ex. {{preco}})", () => {
    expect(render("{{preco}}tem preço{{/preco}}", { preco: "R$ 5" })).toBe("tem preço");
    expect(render("{{preco}}tem preço{{/preco}}", {})).toBe("");
  });

  it("blocos aninhados resolvem por dentro", () => {
    const t = "{{a}}A{{b}}B{{/b}}{{/a}}";
    expect(render(t, { a: "1", b: "1" })).toBe("AB");
    expect(render(t, { a: "1" })).toBe("A");
    expect(render(t, { b: "1" })).toBe("");
  });
});

describe("hermeticidade — valor nunca re-parseado", () => {
  it("$ dentro de um valor sai como texto, não reabre tag", () => {
    expect(render("$nome", { nome: "$preco" })).toBe("$preco");
  });

  it("{{ dentro de um valor não reabre bloco", () => {
    expect(render("$nome", { nome: "{{cupom}}X{{/cupom}}" })).toBe("{{cupom}}X{{/cupom}}");
  });

  it("nome de produto com $ e {{ passa literal", () => {
    const out = render("Produto: $nome_produto", {
      nome_produto: "Cabo $USB {{50% off}}",
    });
    expect(out).toBe("Produto: Cabo $USB {{50% off}}");
  });
});

describe("validação de balanceamento", () => {
  it("rejeita {{cupom}} sem fecho", () => {
    expect(() => parseTemplate("{{cupom}}oi")).toThrow(TemplateMalFormadoError);
  });

  it("rejeita {{/cupom}} órfão", () => {
    expect(() => parseTemplate("oi{{/cupom}}")).toThrow(TemplateMalFormadoError);
  });

  it("rejeita fecho que não casa o slug aberto", () => {
    expect(() => parseTemplate("{{a}}x{{/b}}")).toThrow(TemplateMalFormadoError);
  });

  it("aceita template balanceado (positivo + negativo)", () => {
    expect(validarTemplate("{{a}}x{{/a}}{{^a}}y{{/a}}")).toEqual({ valido: true });
  });

  it("validarTemplate devolve motivo em vez de lançar", () => {
    const r = validarTemplate("{{a}}x");
    expect(r.valido).toBe(false);
    if (!r.valido) expect(r.motivo).toContain("sem fecho");
  });
});
