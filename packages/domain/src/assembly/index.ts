// @divulga/domain — POST ASSEMBLY module. montagem-do-post.md.
//
// HERMETIC and DETERMINISTIC render by job_id: transforms
// {canonical product, link, coupon?, template, variables, preview} into the ready
// `Post` from @divulga/contracts. Pure function (zero I/O): the layer above
// (campaign) loads the data from the database and calls `buildPost`.
//
// Guarantees (from the doc):
//  - same job_id ⇒ same Post (deterministic variable draw);
//  - resolved values are LITERAL text (never re-parsed);
//  - {{tag}}/{{^tag}} blocks balanced (malformed is rejected);
//  - an inapplicable/dead coupon does not enter (degrades gracefully);
//  - discounted price computed, never negative;
//  - invalid product → REFUSES to assemble (does not render an empty link).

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
