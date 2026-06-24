// MONTAGEM §4–§5 — orquestrador. montagem-do-post.md (a frente inteira).
//
// `montarPost(entrada)` → { post, templateVersion }, render HERMÉTICA e
// DETERMINÍSTICA por id_pedido (mesmo id_pedido ⇒ mesmo Post):
//   1) revalida o template (rejeita mal-formado) e parseia → AST;
//   2) resolve o ambiente: tags do sistema + cupom aplicado + $variáveis
//      sorteadas por id_pedido;
//   3) renderiza o corpo (blocos {{cupom}}/{{^cupom}} resolvidos);
//   4) monta a `previa` do card conforme os controles (título/descrição/imagem);
//   5) devolve um Post de @divulga/contracts (card vs mídia).
//
// Ramo degradado: produto inválido → RECUSA montar (ProdutoInvalidoError),
// bloqueia em vez de renderizar link vazio.

import type { Post } from "@divulga/contracts";

import { aplicarCupom } from "./cupom.js";
import { formatarPreco } from "./formato.js";
import { parseTemplate } from "./template-parse.js";
import { renderTemplate, type Ambiente } from "./template-render.js";
import { resolverVariaveis } from "./variaveis.js";
import {
  ProdutoInvalidoError,
  type MontagemEntrada,
  type MontagemResultado,
  type PreviewConfig,
  type ProdutoCanonico,
} from "./tipos.js";

// Tags do sistema (montagem-do-post.md §Template). $variáveis do usuário entram
// por cima destas no ambiente (mas não podem mascarar uma tag do sistema).
const TAGS_SISTEMA = new Set([
  "nome_produto",
  "preco",
  "preco_com_cupom",
  "cupom",
  "link_cupom",
  "link_produto",
]);

/**
 * Produto válido p/ montar? Exige par canônico + ao menos identidade mínima.
 * Degradado NÃO é inválido — é o card genérico (imagem genérica + link), que a
 * resolução já decidiu; a montagem o aceita e só omite o que falta (via blocos).
 */
function validarProduto(p: ProdutoCanonico, link: string): void {
  if (!link || link.trim() === "") {
    throw new ProdutoInvalidoError("link ausente (a montagem não renderiza link vazio)");
  }
  // par canônico tem de existir (identidade do produto).
  if (p.shopId === undefined || p.shopId === null || p.itemId === undefined || p.itemId === null) {
    throw new ProdutoInvalidoError("produto sem par canônico (shop × item)");
  }
}

/** Monta a prévia do card a partir dos controles + valores resolvidos. */
function montarPrevia(
  cfg: PreviewConfig,
  produto: ProdutoCanonico,
  precoExibido: string | undefined,
): Post["previa"] | undefined {
  // Sem imagem do produto → SEM card (texto + link cru; o WhatsApp desdobra o
  // link sozinho). O card só existe com uma imagem que o ancore.
  if (!produto.imagemSegura) return undefined;

  const previa: { titulo?: string; descricao?: string; imagem?: string } = {};

  if (cfg.titulo && produto.nome) previa.titulo = produto.nome;
  if (cfg.descricao && precoExibido) previa.descricao = precoExibido;

  // imagem: original = a fonte segura tal qual; paisagem = quadro 1200×630.
  // A montagem só REFERENCIA a composição (ref opaca); a renderização real do
  // quadro/cor de fundo é da camada de imagem (não re-comprime aqui).
  previa.imagem =
    cfg.imagem === "paisagem"
      ? `${produto.imagemSegura}#paisagem-1200x630;bg=${cfg.corFundo}`
      : produto.imagemSegura;

  return previa;
}

/** A função pública da frente de montagem. */
export function montarPost(
  entrada: MontagemEntrada,
  agora: Date = new Date(),
): MontagemResultado {
  const { produto, link, template, variaveis, cupom, preview, modo, idPedido } = entrada;

  // (0) ramo degradado: produto inválido → bloqueia.
  validarProduto(produto, link);

  // (1) parse + validação do template (rejeita mal-formado).
  const ast = parseTemplate(template.corpo);

  // (2) cupom aplicado (ou não) + preços.
  const cupomAplic = aplicarCupom(produto, cupom, agora);
  const temPreco = produto.preco !== null && produto.preco > 0;
  const precoFmt = temPreco ? formatarPreco(produto.preco!) : "";
  const precoComCupomFmt = cupomAplic.aplicavel ? formatarPreco(cupomAplic.precoComCupom) : "";

  // $variáveis sorteadas deterministicamente por id_pedido.
  const vars = resolverVariaveis(variaveis, idPedido);

  // (2b) ambiente de resolução — tags do sistema primeiro, $variáveis por cima
  // (sem mascarar as do sistema). Tudo é TEXTO LITERAL.
  const sistema: Record<string, string> = {
    nome_produto: produto.nome ?? "",
    preco: precoFmt,
    preco_com_cupom: precoComCupomFmt,
    cupom: cupomAplic.aplicavel ? cupomAplic.codigo : "",
    // sem endpoint de link-de-cupom separado: o link do produto serve aos dois;
    // o bloco {{cupom}} governa quando aparece. (campo reservado p/ futuro.)
    link_cupom: cupomAplic.aplicavel ? link : "",
    link_produto: link,
  };

  const amb: Ambiente = (slug) => {
    if (TAGS_SISTEMA.has(slug)) return sistema[slug];
    return vars.get(slug); // $variável do usuário; undefined = desconhecida → vazio
  };

  // (3) render do corpo (blocos condicionais resolvidos).
  const texto = renderTemplate(ast, amb);

  // (4) prévia do card (só no modo card; em mídia a imagem é mídia real).
  const precoExibido = cupomAplic.aplicavel ? precoComCupomFmt : precoFmt || undefined;

  let post: Post;
  if (modo === "midia") {
    post = {
      tipo: "midia",
      texto,
      ...(produto.imagemSegura
        ? { midia: { tipo: "imagem" as const, ref: produto.imagemSegura, caption: texto } }
        : {}),
    };
  } else {
    const previa = montarPrevia(preview, produto, precoExibido);
    post = {
      tipo: "card",
      texto,
      // sem imagem → sem card: `previa` ausente, o WhatsApp desdobra o link cru.
      ...(previa ? { previa } : {}),
    };
  }

  return { post, templateVersion: template.version };
}
