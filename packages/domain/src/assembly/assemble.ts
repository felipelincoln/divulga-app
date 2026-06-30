// ASSEMBLY §4–§5 — orchestrator. montagem-do-post.md (the whole front).
//
// `buildPost(input)` → { post }, a HERMETIC and DETERMINISTIC
// render by job_id (same job_id ⇒ same Post):
//   1) revalidates the template (rejects malformed) and parses → AST;
//   2) resolves the environment: system tags + applied coupon + $variables
//      drawn by job_id;
//   3) renders the body ({{cupom}}/{{^cupom}} blocks resolved);
//   4) builds the card's `preview` per the controls (title/description/image);
//   5) returns a Post from @divulga/contracts (card vs media).
//
// Degraded branch: invalid product → REFUSES to assemble (InvalidProductError),
// blocks instead of rendering an empty link.

import type { Post } from "@divulga/contracts";
import { pickBestCoupon, priceWithCoupon, resolveVariables } from "@divulga/contracts";

import { formatPrice } from "./format.js";
import { parseTemplate } from "./template-parse.js";
import { renderTemplate, type Environment } from "./template-render.js";
import {
  InvalidProductError,
  type AssemblyInput,
  type AssemblyResult,
  type PreviewConfig,
  type CanonicalProduct,
} from "./types.js";

// System tags (montagem-do-post.md §Template). The user's $variables layer on
// top of these in the environment (but can't mask a system tag).
const SYSTEM_TAGS = new Set([
  "nome_produto",
  "preco",
  "preco_com_cupom",
  "cupom",
  "link_cupom",
  "link_produto",
]);

/**
 * Product valid to assemble? Requires the canonical pair + at least minimal
 * identity. Degraded is NOT invalid — it's the generic card (generic image +
 * link), already decided by resolution; assembly accepts it and only omits what's
 * missing (via blocks).
 */
function validateProduct(p: CanonicalProduct, link: string): void {
  if (!link || link.trim() === "") {
    throw new InvalidProductError("link missing (assembly does not render an empty link)");
  }
  // the canonical pair must exist (product identity).
  if (p.shopId === undefined || p.shopId === null || p.itemId === undefined || p.itemId === null) {
    throw new InvalidProductError("product without canonical pair (shop × item)");
  }
}

/** Builds the card preview from the controls + resolved values. */
function buildPreview(
  cfg: PreviewConfig,
  product: CanonicalProduct,
  displayedPrice: string | undefined,
): Post["preview"] | undefined {
  // No product image → NO card (text + raw link; WhatsApp unfurls the link on
  // its own). The card only exists with an image to anchor it.
  if (!product.safeImage) return undefined;

  const preview: { title?: string; description?: string; image?: string } = {};

  if (cfg.title && product.name) preview.title = product.name;
  if (cfg.description && displayedPrice) preview.description = displayedPrice;

  // image: original = the safe source as-is; landscape = a 1200×630 frame.
  // Assembly only REFERENCES the composition (opaque ref); the actual rendering
  // of the frame/background color belongs to the image layer (no re-compression
  // here).
  preview.image =
    cfg.image === "landscape"
      ? `${product.safeImage}#paisagem-1200x630;bg=${cfg.backgroundColor}`
      : product.safeImage;

  return preview;
}

/** The assembly front's public function. */
export function buildPost(
  input: AssemblyInput,
  now: Date = new Date(),
): AssemblyResult {
  const { product, link, templateBody, variables, coupons, preview, mode, jobId } = input;

  // (0) degraded branch: invalid product → blocks.
  validateProduct(product, link);

  // (1) template parse + validation (rejects malformed).
  const ast = parseTemplate(templateBody);

  // (2) BEST applicable coupon (multi → one per product) + prices. The pure
  // contracts rules pick the biggest applicable discount; null ⇒ no coupon enters
  // (the {{cupom}} block is omitted — no From/To without savings).
  const couponCtx = { price: product.price ?? 0, isOfficial: product.isOfficial, now };
  const bestCoupon = pickBestCoupon(coupons, couponCtx);
  const couponApplicable = bestCoupon !== null;
  const finalPrice = bestCoupon ? priceWithCoupon(bestCoupon, couponCtx) : (product.price ?? 0);
  const couponCode = bestCoupon?.name ?? "";

  const hasPrice = product.price !== null && product.price > 0;
  const priceFmt = hasPrice ? formatPrice(product.price!) : "";
  const priceWithCouponFmt = couponApplicable ? formatPrice(finalPrice) : "";

  // $variables drawn deterministically by job_id.
  const vars = resolveVariables(variables, jobId);

  // (2b) resolution environment — system tags first, $variables on top (without
  // masking the system ones). Everything is LITERAL TEXT.
  const system: Record<string, string> = {
    nome_produto: product.name ?? "",
    preco: priceFmt,
    preco_com_cupom: priceWithCouponFmt,
    cupom: couponApplicable ? couponCode : "",
    // no separate coupon-link endpoint: the product link serves both; the
    // {{cupom}} block governs when it appears. (field reserved for the future.)
    link_cupom: couponApplicable ? link : "",
    link_produto: link,
  };

  const env: Environment = (slug) => {
    if (SYSTEM_TAGS.has(slug)) return system[slug];
    return vars.get(slug); // user $variable; undefined = unknown → empty
  };

  // (3) render the body (conditional blocks resolved).
  const text = renderTemplate(ast, env);

  // (4) card preview (only in card mode; in media the image is real media).
  const displayedPrice = couponApplicable ? priceWithCouponFmt : priceFmt || undefined;

  let post: Post;
  if (mode === "media") {
    post = {
      type: "media",
      text,
      ...(product.safeImage
        ? { media: { type: "image" as const, ref: product.safeImage, caption: text } }
        : {}),
    };
  } else {
    const previewContent = buildPreview(preview, product, displayedPrice);
    post = {
      type: "card",
      text,
      // no image → no card: `preview` absent, WhatsApp unfurls the raw link.
      ...(previewContent ? { preview: previewContent } : {}),
    };
  }

  return { post };
}
