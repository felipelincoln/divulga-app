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

import { TemplateMalFormadoError } from "./tipos.js";

// `slug` válido: [a-z0-9_]+ (tags do sistema e $variáveis do usuário).
const SLUG = "[a-zA-Z0-9_]+";

export type No =
  | { readonly tipo: "texto"; readonly valor: string }
  | { readonly tipo: "tag"; readonly slug: string }
  | {
      readonly tipo: "bloco";
      readonly slug: string;
      readonly negado: boolean;
      readonly filhos: readonly No[];
    };

// Token interno do scanner (achata o corpo antes de montar a árvore).
type Token =
  | { kind: "texto"; valor: string }
  | { kind: "tag"; slug: string }
  | { kind: "abre"; slug: string; negado: boolean }
  | { kind: "fecha"; slug: string };

// Reconhece, na posição `i`, um marcador de bloco ou uma tag. Devolve o token e
// o nº de chars consumidos, ou null se ali começa texto literal.
const RE_ABRE = new RegExp(`^\\{\\{(\\^?)(${SLUG})\\}\\}`);
const RE_FECHA = new RegExp(`^\\{\\{/(${SLUG})\\}\\}`);
const RE_TAG = new RegExp(`^\\$(${SLUG})`);

function lexar(corpo: string): Token[] {
  const tokens: Token[] = [];
  let buffer = "";
  let i = 0;

  const flush = () => {
    if (buffer.length > 0) {
      tokens.push({ kind: "texto", valor: buffer });
      buffer = "";
    }
  };

  while (i < corpo.length) {
    const resto = corpo.slice(i);

    // Ordem importa: {{/ antes de {{ (senão `/slug` viraria slug inválido).
    const mFecha = RE_FECHA.exec(resto);
    if (mFecha) {
      flush();
      tokens.push({ kind: "fecha", slug: mFecha[1]! });
      i += mFecha[0].length;
      continue;
    }

    const mAbre = RE_ABRE.exec(resto);
    if (mAbre) {
      flush();
      tokens.push({ kind: "abre", slug: mAbre[2]!, negado: mAbre[1] === "^" });
      i += mAbre[0].length;
      continue;
    }

    const mTag = RE_TAG.exec(resto);
    if (mTag) {
      flush();
      tokens.push({ kind: "tag", slug: mTag[1]! });
      i += mTag[0].length;
      continue;
    }

    // Caractere literal — acumula no buffer de texto.
    buffer += corpo[i];
    i += 1;
  }

  flush();
  return tokens;
}

// Constrói a árvore a partir dos tokens, validando o balanceamento por pilha.
function montarArvore(tokens: readonly Token[]): No[] {
  interface Frame {
    slug: string;
    negado: boolean;
    filhos: No[];
  }
  const raiz: No[] = [];
  const pilha: Frame[] = [];
  const topo = (): No[] => (pilha.length > 0 ? pilha[pilha.length - 1]!.filhos : raiz);

  for (const tok of tokens) {
    switch (tok.kind) {
      case "texto":
        topo().push({ tipo: "texto", valor: tok.valor });
        break;
      case "tag":
        topo().push({ tipo: "tag", slug: tok.slug });
        break;
      case "abre":
        pilha.push({ slug: tok.slug, negado: tok.negado, filhos: [] });
        break;
      case "fecha": {
        const frame = pilha.pop();
        if (!frame) {
          throw new TemplateMalFormadoError(`fecho órfão {{/${tok.slug}}}`);
        }
        if (frame.slug !== tok.slug) {
          throw new TemplateMalFormadoError(
            `fecho {{/${tok.slug}}} não casa com a abertura {{${frame.negado ? "^" : ""}${frame.slug}}}`,
          );
        }
        topo().push({
          tipo: "bloco",
          slug: frame.slug,
          negado: frame.negado,
          filhos: frame.filhos,
        });
        break;
      }
    }
  }

  if (pilha.length > 0) {
    const aberto = pilha[pilha.length - 1]!;
    throw new TemplateMalFormadoError(
      `bloco {{${aberto.negado ? "^" : ""}${aberto.slug}}} sem fecho {{/${aberto.slug}}}`,
    );
  }

  return raiz;
}

/** Parseia o corpo do template em AST; rejeita blocos não-balanceados. */
export function parseTemplate(corpo: string): No[] {
  return montarArvore(lexar(corpo));
}

/**
 * Valida o corpo sem produzir a árvore (p/ o editor: salvar só se válido).
 * Devolve `{ valido: true }` ou `{ valido: false, motivo }`.
 */
export function validarTemplate(
  corpo: string,
): { valido: true } | { valido: false; motivo: string } {
  try {
    parseTemplate(corpo);
    return { valido: true };
  } catch (e) {
    if (e instanceof TemplateMalFormadoError) {
      return { valido: false, motivo: e.message };
    }
    throw e;
  }
}
