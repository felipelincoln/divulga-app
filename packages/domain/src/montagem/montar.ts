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

import { applyCoupon } from "./cupom.js";
import { formatPrice } from "./formato.js";
import { parseTemplate } from "./template-parse.js";
import { renderTemplate, type Environment } from "./template-render.js";
import { resolveVariables } from "./variaveis.js";
import {
  InvalidProductError,
  type AssemblyInput,
  type AssemblyResult,
  type PreviewConfig,
  type CanonicalProduct,
} from "./tipos.js";

// Tags do sistema (montagem-do-post.md §Template). $variáveis do usuário entram
// por cima destas no ambiente (mas não podem mascarar uma tag do sistema).
const SYSTEM_TAGS = new Set([
  "product_name",
  "preco",
  "price_with_coupon",
  "cupom",
  "coupon_link",
  "product_link",
]);

/**
 * Produto válido p/ montar? Exige par canônico + ao menos identidade mínima.
 * Degradado NÃO é inválido — é o card genérico (imagem genérica + link), que a
 * resolução já decidiu; a montagem o aceita e só omite o que falta (via blocos).
 */
function validateProduct(p: CanonicalProduct, link: string): void {
  if (!link || link.trim() === "") {
    throw new InvalidProductError("link ausente (a montagem não renderiza link vazio)");
  }
  // par canônico tem de existir (identidade do produto).
  if (p.shopId === undefined || p.shopId === null || p.itemId === undefined || p.itemId === null) {
    throw new InvalidProductError("produto sem par canônico (shop × item)");
  }
}

/** Monta a prévia do card a partir dos controles + valores resolvidos. */
function buildPreview(
  cfg: PreviewConfig,
  product: CanonicalProduct,
  displayedPrice: string | undefined,
): Post["preview"] | undefined {
  // Sem imagem do produto → SEM card (texto + link cru; o WhatsApp desdobra o
  // link sozinho). O card só existe com uma imagem que o ancore.
  if (!product.safeImage) return undefined;

  const preview: { title?: string; description?: string; image?: string } = {};

  if (cfg.title && product.name) preview.title = product.name;
  if (cfg.description && displayedPrice) preview.description = displayedPrice;

  // imagem: original = a fonte segura tal qual; paisagem = quadro 1200×630.
  // A montagem só REFERENCIA a composição (ref opaca); a renderização real do
  // quadro/cor de fundo é da camada de imagem (não re-comprime aqui).
  preview.image =
    cfg.image === "landscape"
      ? `${product.safeImage}#paisagem-1200x630;bg=${cfg.backgroundColor}`
      : product.safeImage;

  return preview;
}

/** A função pública da frente de montagem. */
export function buildPost(
  entrada: AssemblyInput,
  now: Date = new Date(),
): AssemblyResult {
  const { product, link, template, variables, coupon, preview, mode, jobId } = entrada;

  // (0) ramo degradado: produto inválido → bloqueia.
  validateProduct(product, link);

  // (1) parse + validação do template (rejeita mal-formado).
  const ast = parseTemplate(template.body);

  // (2) cupom aplicado (ou não) + preços.
  const appliedCoupon = applyCoupon(product, coupon, now);
  const hasPrice = product.price !== null && product.price > 0;
  const priceFmt = hasPrice ? formatPrice(product.price!) : "";
  const priceWithCouponFmt = appliedCoupon.applicable ? formatPrice(appliedCoupon.priceWithCoupon) : "";

  // $variáveis sorteadas deterministicamente por id_pedido.
  const vars = resolveVariables(variables, jobId);

  // (2b) ambiente de resolução — tags do sistema primeiro, $variáveis por cima
  // (sem mascarar as do sistema). Tudo é TEXTO LITERAL.
  const system: Record<string, string> = {
    product_name: product.name ?? "",
    price: priceFmt,
    price_with_coupon: priceWithCouponFmt,
    coupon: appliedCoupon.applicable ? appliedCoupon.code : "",
    // sem endpoint de link-de-cupom separado: o link do produto serve aos dois;
    // o bloco {{cupom}} governa quando aparece. (campo reservado p/ futuro.)
    coupon_link: appliedCoupon.applicable ? link : "",
    product_link: link,
  };

  const env: Environment = (slug) => {
    if (SYSTEM_TAGS.has(slug)) return system[slug];
    return vars.get(slug); // $variável do usuário; undefined = desconhecida → vazio
  };

  // (3) render do corpo (blocos condicionais resolvidos).
  const text = renderTemplate(ast, env);

  // (4) prévia do card (só no modo card; em mídia a imagem é mídia real).
  const displayedPrice = appliedCoupon.applicable ? priceWithCouponFmt : priceFmt || undefined;

  let post: Post;
  if (mode === "media") {
    post = {
      type: "media",
      text,
      ...(product.safeImage
        ? { media: { type: "imagem" as const, ref: product.safeImage, caption: text } }
        : {}),
    };
  } else {
    const previewContent = buildPreview(preview, product, displayedPrice);
    post = {
      type: "card",
      text,
      // sem imagem → sem card: `previa` ausente, o WhatsApp desdobra o link cru.
      ...(previewContent ? { preview: previewContent } : {}),
    };
  }

  return { post, templateVersion: template.version };
}
