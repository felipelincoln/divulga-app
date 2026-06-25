// MONTAGEM §1 — parser de template → AST. montagem-do-post.md §Template.
//
// Gramática (mínima, suficiente p/ o doc):
//   corpo   := node*
//   node    := texto | tag | bloco
//   tag     := "$" slug                         (ex. $nome_produto, $preco)
//   bloco   := "{{" slug "}}" node* "{{/" slug "}}"   (positivo)
//            | "{{^" slug "}}" node* "{{/" slug "}}"  (negativo)
//   texto   := qualquer caractere literal
//
// Render HERMÉTICA: o parse acontece UMA vez sobre o TEMPLATE; os valores
// resolvidos (nome do produto, $variável, cupom) entram como TEXTO LITERAL na
// fase de render — nunca são re-parseados. Um `$` ou `{{` dentro de um nome de
// produto sai como texto, porque ele nem passa pelo parser.
//
// Validação: blocos têm de fechar (par {{tag}}…{{/tag}}); {{/tag}} órfão ou
// {{tag}} sem fecho → TemplateMalFormadoError. O fecho casa pelo slug
// ({{/preco}} fecha {{preco}} ou {{^preco}}); aninhamento é permitido e o
// casamento é por pilha (LIFO).

import { MalformedTemplateError } from "./types.js";

// `slug` válido: [a-z0-9_]+ (tags do sistema e $variáveis do usuário).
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

// Token interno do scanner (achata o corpo antes de montar a árvore).
type Token =
  | { kind: "texto"; value: string }
  | { kind: "tag"; slug: string }
  | { kind: "open"; slug: string; negated: boolean }
  | { kind: "close"; slug: string };

// Reconhece, na posição `i`, um marcador de bloco ou uma tag. Devolve o token e
// o nº de chars consumidos, ou null se ali começa texto literal.
const RE_ABRE = new RegExp(`^\\{\\{(\\^?)(${SLUG})\\}\\}`);
const RE_FECHA = new RegExp(`^\\{\\{/(${SLUG})\\}\\}`);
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

    // Ordem importa: {{/ antes de {{ (senão `/slug` viraria slug inválido).
    const mFecha = RE_FECHA.exec(rest);
    if (mFecha) {
      flush();
      tokens.push({ kind: "close", slug: mFecha[1]! });
      i += mFecha[0].length;
      continue;
    }

    const mAbre = RE_ABRE.exec(rest);
    if (mAbre) {
      flush();
      tokens.push({ kind: "open", slug: mAbre[2]!, negated: mAbre[1] === "^" });
      i += mAbre[0].length;
      continue;
    }

    const mTag = RE_TAG.exec(rest);
    if (mTag) {
      flush();
      tokens.push({ kind: "tag", slug: mTag[1]! });
      i += mTag[0].length;
      continue;
    }

    // Caractere literal — acumula no buffer de texto.
    buffer += body[i];
    i += 1;
  }

  flush();
  return tokens;
}

// Constrói a árvore a partir dos tokens, validando o balanceamento por pilha.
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

/** Parseia o corpo do template em AST; rejeita blocos não-balanceados. */
export function parseTemplate(body: string): Node[] {
  return buildTree(lex(body));
}

/**
 * Valida o corpo sem produzir a árvore (p/ o editor: salvar só se válido).
 * Devolve `{ valido: true }` ou `{ valido: false, motivo }`.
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
