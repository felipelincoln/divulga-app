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

export { buildPost } from "./assemble.js";
export { applyCoupon } from "./coupon.js";
export type { AppliedCoupon } from "./coupon.js";
export { parseTemplate, validateTemplate } from "./template-parse.js";
export type { Node } from "./template-parse.js";
export { renderTemplate } from "./template-render.js";
export type { Environment } from "./template-render.js";
export { resolveVariables, drawValue } from "./variables.js";
export { formatPrice } from "./format.js";

export {
  PREVIEW_DEFAULT,
  InvalidProductError,
  MalformedTemplateError,
} from "./types.js";
export type {
  Coupon,
  CouponType,
  PostMode,
  AssemblyInput,
  AssemblyResult,
  PreviewImage,
  PreviewConfig,
  CanonicalProduct,
  TemplateRef,
  VariableLib,
} from "./types.js";
