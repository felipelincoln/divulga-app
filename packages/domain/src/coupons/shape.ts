// COUPONS — PURE shape helpers (no DB/I/O). Maps the coupon_v2 Prisma row → the wire
// item (Decimal → number, for the API/web later) and → the contracts CouponConfig (for
// the pure rules). ONE place to change when a column is added (mirrors inventory/shape.ts).

import type { Prisma } from "@divulga/db";
import type { CouponConfig, CouponKind } from "@divulga/contracts";

/** The coupon_v2 row fields the mappers consume (structural — Prisma model row). */
export interface CouponRow {
  id: string;
  name: string;
  type: CouponKind;
  value: Prisma.Decimal;
  maxDiscount: Prisma.Decimal | null;
  minPurchase: Prisma.Decimal | null;
  validUntil: Date | null;
  onlyOfficialStore: boolean;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The wire item (API → web later). Decimal → number; dates as-is. */
export interface CouponItem {
  id: string;
  name: string;
  type: CouponKind;
  value: number;
  maxDiscount: number | null;
  minPurchase: number | null;
  validUntil: Date | null;
  onlyOfficialStore: boolean;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function rowToCoupon(row: CouponRow): CouponItem {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    value: Number(row.value),
    maxDiscount: row.maxDiscount == null ? null : Number(row.maxDiscount),
    minPurchase: row.minPurchase == null ? null : Number(row.minPurchase),
    validUntil: row.validUntil,
    onlyOfficialStore: row.onlyOfficialStore,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Maps a row → the pure CouponConfig the contracts rules operate on. */
export function rowToConfig(row: CouponRow): CouponConfig {
  return {
    name: row.name,
    type: row.type,
    value: Number(row.value),
    maxDiscount: row.maxDiscount == null ? null : Number(row.maxDiscount),
    minPurchase: row.minPurchase == null ? null : Number(row.minPurchase),
    validUntil: row.validUntil,
    onlyOfficialStore: row.onlyOfficialStore,
  };
}
