// MONTAGEM §1 (render) — AST → texto, HERMÉTICO. montagem-do-post.md §Template.
//
// Ordem fixa: primeiro a ESTRUTURA já está resolvida (o parse produziu a árvore
// de tags/blocos); aqui só INJETAMOS os valores. Todo valor resolvido é TEXTO
// LITERAL — nunca re-parseado por uma segunda passada (um `$` ou `{{` no valor
// sai como texto, não reabre tag/bloco).
//
// Predicado dos blocos: um bloco (positivo ou negativo) é governado por "a tag
// tem valor NÃO-VAZIO":
//   {{tag}} … {{/tag}}   aparece SE valor(tag) é não-vazio
//   {{^tag}} … {{/tag}}  aparece SE valor(tag) é vazio/ausente
// Tag desconhecida ou sem valor → resolve VAZIO.

import type { Node } from "./template-parse.js";

/**
 * Ambiente de resolução: dado um slug, devolve o valor (texto literal) ou
 * undefined/"" se ausente/vazio. É o ÚNICO ponto de injeção de dados — garante
 * a hermeticidade (os valores entram aqui, já como string).
 */
export type Environment = (slug: string) => string | undefined;

function hasValue(env: Environment, slug: string): boolean {
  const v = env(slug);
  return v !== undefined && v !== "";
}

function renderNodes(nos: readonly Node[], env: Environment): string {
  let out = "";
  for (const no of nos) {
    switch (no.type) {
      case "texto":
        out += no.value;
        break;
      case "tag":
        // tag ausente/desconhecida → vazio; valor entra LITERAL (sem re-parse).
        out += env(no.slug) ?? "";
        break;
      case "bloco": {
        const present = hasValue(env, no.slug);
        // positivo aparece quando presente; negado quando ausente.
        const show = no.negated ? !present : present;
        if (show) out += renderNodes(no.children, env);
        break;
      }
    }
  }
  return out;
}

/** Renderiza a AST com o ambiente de valores → texto final do post. */
export function renderTemplate(nos: readonly Node[], env: Environment): string {
  return renderNodes(nos, env);
}
