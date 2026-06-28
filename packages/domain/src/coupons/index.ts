// COUPONS module — the single owner of the coupon_v2 table (the NEW per-account coupon
// library). CRUD (list/get/create/update/archive) under RLS, soft-delete; the PURE rules
// (apply math, applicability, pickBestCoupon) live in @divulga/contracts. FOUNDATION —
// NOT wired to assembly/template/campaign/API/UI yet; we connect it in the template redesign.

export {
  listCoupons,
  getCoupon,
  createCoupon,
  updateCoupon,
  archiveCoupon,
  type CouponInput,
  type ListCouponsOpts,
} from "./service.js";

export {
  rowToCoupon,
  rowToConfig,
  type CouponItem,
  type CouponRow,
} from "./shape.js";
