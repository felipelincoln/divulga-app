// @divulga/domain — módulo MONTAGEM DO POST. montagem-do-post.md.
//
// Render HERMÉTICA e DETERMINÍSTICA por id_pedido: transforma
// {produto canônico, link, cupom?, template, variáveis, preview} no `Post`
// pronto de @divulga/contracts. Função pura (zero I/O): a camada de cima
// (campanha) carrega os dados do banco e chama `montarPost`.
//
// Garantias (do doc):
//  - mesmo id_pedido ⇒ mesmo Post (sorteio de variável determinístico);
//  - valores resolvidos são texto LITERAL (nunca re-parseados);
//  - blocos {{tag}}/{{^tag}} balanceados (mal-formado é rejeitado);
//  - cupom inaplicável/morto não entra (degrada gracioso);
//  - preço com desconto calculado, nunca negativo;
//  - produto inválido → RECUSA montar (não renderiza link vazio).

export { montarPost } from "./montar.js";
export { aplicarCupom } from "./cupom.js";
export type { CupomAplicado } from "./cupom.js";
export { parseTemplate, validarTemplate } from "./template-parse.js";
export type { No } from "./template-parse.js";
export { renderTemplate } from "./template-render.js";
export type { Ambiente } from "./template-render.js";
export { resolverVariaveis, sortearValor } from "./variaveis.js";
export { formatarPreco } from "./formato.js";

export {
  PREVIEW_DEFAULT,
  ProdutoInvalidoError,
  TemplateMalFormadoError,
} from "./tipos.js";
export type {
  Cupom,
  CupomTipo,
  ModoPost,
  MontagemEntrada,
  MontagemResultado,
  PreviaImagem,
  PreviewConfig,
  ProdutoCanonico,
  TemplateRef,
  VariavelLib,
} from "./tipos.js";
