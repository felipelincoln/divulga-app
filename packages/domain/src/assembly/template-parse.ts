// ASSEMBLY §1 — template parser → AST. montagem-do-post.md §Template.
//
// Grammar (minimal, enough for the doc):
//   body    := node*
//   node    := text | tag | block
//   tag     := "$" slug                         (e.g. $nome_produto, $preco)
//   block   := "{{" slug "}}" node* "{{/" slug "}}"   (positive)
//            | "{{^" slug "}}" node* "{{/" slug "}}"  (negative)
//   text    := any literal character
//
// HERMETIC render: parsing happens ONCE over the TEMPLATE; the resolved values
// (product name, $variable, coupon) enter as LITERAL TEXT in the render phase —
// they're never re-parsed. A `$` or `{{` inside a product name comes out as text,
// because it never goes through the parser.
//
// Validation: blocks must close (the {{tag}}…{{/tag}} pair); an orphan {{/tag}}
// or an unclosed {{tag}} → MalformedTemplateError. The close matches by slug
// ({{/preco}} closes {{preco}} or {{^preco}}); nesting is allowed and matching is
// stack-based (LIFO).

import { MalformedTemplateError } from "./types.js";

// valid `slug`: [a-z0-9_]+ (system tags and the user's $variables).
const SLUG = "[a-zA-Z0-9_]+";

export type Node =
  | { readonly type: "texto"; readonly value: string }
  | { readonly type: "tag"; readonly slug: string }
  | {
      readonly type: "bloco";
      readonly slug: string;
      readonly negated: boolean;
      readonly children: readonly Node[];
    };

// Internal scanner token (flattens the body before building the tree).
type Token =
  | { kind: "texto"; value: string }
  | { kind: "tag"; slug: string }
  | { kind: "open"; slug: string; negated: boolean }
  | { kind: "close"; slug: string };

// Recognizes, at position `i`, a block marker or a tag. Returns the token and the
// number of chars consumed, or null if literal text starts there.
const RE_OPEN = new RegExp(`^\\{\\{(\\^?)(${SLUG})\\}\\}`);
const RE_CLOSE = new RegExp(`^\\{\\{/(${SLUG})\\}\\}`);
const RE_TAG = new RegExp(`^\\$(${SLUG})`);

function lex(body: string): Token[] {
  const tokens: Token[] = [];
  let buffer = "";
  let i = 0;

  const flush = () => {
    if (buffer.length > 0) {
      tokens.push({ kind: "texto", value: buffer });
      buffer = "";
    }
  };

  while (i < body.length) {
    const rest = body.slice(i);

    // Order matters: {{/ before {{ (otherwise `/slug` would become an invalid slug).
    const mClose = RE_CLOSE.exec(rest);
    if (mClose) {
      flush();
      tokens.push({ kind: "close", slug: mClose[1]! });
      i += mClose[0].length;
      continue;
    }

    const mOpen = RE_OPEN.exec(rest);
    if (mOpen) {
      flush();
      tokens.push({ kind: "open", slug: mOpen[2]!, negated: mOpen[1] === "^" });
      i += mOpen[0].length;
      continue;
    }

    const mTag = RE_TAG.exec(rest);
    if (mTag) {
      flush();
      tokens.push({ kind: "tag", slug: mTag[1]! });
      i += mTag[0].length;
      continue;
    }

    // Literal character — accumulate in the text buffer.
    buffer += body[i];
    i += 1;
  }

  flush();
  return tokens;
}

// Builds the tree from the tokens, validating balance via a stack.
function buildTree(tokens: readonly Token[]): Node[] {
  interface Frame {
    slug: string;
    negated: boolean;
    children: Node[];
  }
  const root: Node[] = [];
  const stack: Frame[] = [];
  const top = (): Node[] => (stack.length > 0 ? stack[stack.length - 1]!.children : root);

  for (const tok of tokens) {
    switch (tok.kind) {
      case "texto":
        top().push({ type: "texto", value: tok.value });
        break;
      case "tag":
        top().push({ type: "tag", slug: tok.slug });
        break;
      case "open":
        stack.push({ slug: tok.slug, negated: tok.negated, children: [] });
        break;
      case "close": {
        const frame = stack.pop();
        if (!frame) {
          throw new MalformedTemplateError(`fecho órfão {{/${tok.slug}}}`);
        }
        if (frame.slug !== tok.slug) {
          throw new MalformedTemplateError(
            `fecho {{/${tok.slug}}} não casa com a abertura {{${frame.negated ? "^" : ""}${frame.slug}}}`,
          );
        }
        top().push({
          type: "bloco",
          slug: frame.slug,
          negated: frame.negated,
          children: frame.children,
        });
        break;
      }
    }
  }

  if (stack.length > 0) {
    const open = stack[stack.length - 1]!;
    throw new MalformedTemplateError(
      `bloco {{${open.negated ? "^" : ""}${open.slug}}} sem fecho {{/${open.slug}}}`,
    );
  }

  return root;
}

/** Parses the template body into an AST; rejects unbalanced blocks. */
export function parseTemplate(body: string): Node[] {
  return buildTree(lex(body));
}

/**
 * Validates the body without producing the tree (for the editor: save only if
 * valid). Returns `{ valid: true }` or `{ valid: false, reason }`.
 */
export function validateTemplate(
  body: string,
): { valid: true } | { valid: false; reason: string } {
  try {
    parseTemplate(body);
    return { valid: true };
  } catch (e) {
    if (e instanceof MalformedTemplateError) {
      return { valid: false, reason: e.message };
    }
    throw e;
  }
}
