// ASSEMBLY §1 (render) — AST → text, HERMETIC. montagem-do-post.md §Template.
//
// Fixed order: first the STRUCTURE is already resolved (the parse produced the tree
// of tags/blocks); here we only INJECT the values. Every resolved value is LITERAL
// TEXT — never re-parsed by a second pass (a `$` or `{{` in the value comes out as
// text, it does not reopen a tag/block).
//
// Block predicate: a block (positive or negative) is governed by "the tag has a
// NON-EMPTY value":
//   {{tag}} … {{/tag}}   appears IF value(tag) is non-empty
//   {{^tag}} … {{/tag}}  appears IF value(tag) is empty/absent
// Unknown tag or no value → resolves EMPTY.

import type { Node } from "./template-parse.js";

/**
 * Resolution environment: given a slug, returns the value (literal text) or
 * undefined/"" if absent/empty. It's the ONLY data injection point — it guarantees
 * hermeticity (the values enter here, already as strings).
 */
export type Environment = (slug: string) => string | undefined;

function hasValue(env: Environment, slug: string): boolean {
  const v = env(slug);
  return v !== undefined && v !== "";
}

function renderNodes(nodes: readonly Node[], env: Environment): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "texto":
        out += node.value;
        break;
      case "tag":
        // absent/unknown tag → empty; value enters LITERAL (no re-parse).
        out += env(node.slug) ?? "";
        break;
      case "bloco": {
        const present = hasValue(env, node.slug);
        // positive appears when present; negated when absent.
        const show = node.negated ? !present : present;
        if (show) out += renderNodes(node.children, env);
        break;
      }
    }
  }
  return out;
}

/** Renders the AST with the values environment → final post text. */
export function renderTemplate(nodes: readonly Node[], env: Environment): string {
  return renderNodes(nodes, env);
}
