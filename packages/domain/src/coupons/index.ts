// COUPONS module — the single owner of the coupon table (per-account coupon library).
// CRUD (list/get/create/update/archive) under RLS + a read seam (couponConfigsByIds); the
// PURE rules (apply math, applicability, pickBestCoupon) live in @divulga/contracts. Wired:
// the Cupons screen (CRUD), the campaign eligible-coupon set, and assembly at send time.

export {
  listCoupons,
  getCoupon,
  createCoupon,
  updateCoupon,
  archiveCoupon,
  couponConfigsByIds,
  type CouponInput,
  type ListCouponsOpts,
} from "./service.js";

export {
  rowToCoupon,
  type CouponItem,
  type CouponRow,
} from "./shape.js";
