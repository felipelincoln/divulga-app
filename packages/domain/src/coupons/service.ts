// COUPONS service — the single OWNER of the coupon_v2 table (per-account CRUD, soft-delete).
// Mirrors inventory/ + groups/: impure ops behind one interface, all under withAccount
// (RLS); NOBODY else touches the table. The pure rules live in @divulga/contracts and the
// service validates the MERGED config on write (a partial patch can't make it invalid
// silently — the hole the old coupon had). NOT WIRED to anything yet (no API/UI/assembly).

import type { PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";
import {
  validateCouponConfig,
  type CouponConfig,
  type CouponKind,
} from "@divulga/contracts";

import { rowToConfig, rowToCoupon, type CouponItem } from "./shape.js";

const ITEM_SELECT = {
  id: true,
  name: true,
  type: true,
  value: true,
  maxDiscount: true,
  minPurchase: true,
  validUntil: true,
  onlyOfficialStore: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface CouponInput {
  name: string;
  type: CouponKind;
  value: number;
  maxDiscount?: number | null;
  minPurchase?: number | null;
  validUntil?: Date | null;
  onlyOfficialStore?: boolean;
}

export interface ListCouponsOpts {
  cursor?: string;
  limit?: number;
  search?: string;
}

function assertValid(c: CouponConfig): void {
  const v = validateCouponConfig(c);
  if (!v.valid) throw new Error(`cupom inválido: ${v.reason}`);
}

/** Active (non-archived) coupons, newest first. Keyset pagination. */
export async function listCoupons(
  accountId: string,
  opts: ListCouponsOpts = {},
  client: PrismaClient = prismaSingleton,
): Promise<{ items: CouponItem[]; nextCursor?: string }> {
  const limit = opts.limit ?? 50;
  const search = opts.search?.trim();
  const rows = await withAccount(
    accountId,
    (tx) =>
      tx.couponV2.findMany({
        where: {
          accountId,
          archivedAt: null,
          ...(search ? { name: { contains: search, mode: "insensitive" as const } } : {}),
        },
        select: ITEM_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
      }),
    client,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: page.map(rowToCoupon),
    nextCursor: hasMore ? page[page.length - 1]!.id : undefined,
  };
}

export async function getCoupon(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
): Promise<CouponItem | null> {
  // RLS scopes the read to the account; findUnique returns null cross-tenant.
  const row = await withAccount(
    accountId,
    (tx) => tx.couponV2.findUnique({ where: { id }, select: ITEM_SELECT }),
    client,
  );
  return row ? rowToCoupon(row) : null;
}

export async function createCoupon(
  accountId: string,
  input: CouponInput,
  client: PrismaClient = prismaSingleton,
): Promise<CouponItem> {
  assertValid({
    name: input.name,
    type: input.type,
    value: input.value,
    maxDiscount: input.maxDiscount ?? null,
    minPurchase: input.minPurchase ?? null,
    validUntil: input.validUntil ?? null,
    onlyOfficialStore: input.onlyOfficialStore ?? false,
  });
  const row = await withAccount(
    accountId,
    (tx) =>
      tx.couponV2.create({
        data: {
          accountId,
          name: input.name.trim(),
          type: input.type,
          value: input.value,
          maxDiscount: input.maxDiscount ?? null,
          minPurchase: input.minPurchase ?? null,
          validUntil: input.validUntil ?? null,
          onlyOfficialStore: input.onlyOfficialStore ?? false,
        },
        select: ITEM_SELECT,
      }),
    client,
  );
  return rowToCoupon(row);
}

export async function updateCoupon(
  accountId: string,
  id: string,
  patch: Partial<CouponInput>,
  client: PrismaClient = prismaSingleton,
): Promise<CouponItem> {
  return withAccount(
    accountId,
    async (tx) => {
      const current = await tx.couponV2.findUnique({ where: { id }, select: ITEM_SELECT });
      if (!current) throw new Error("cupom não encontrado");
      const cur = rowToConfig(current);
      // Validate the MERGED config — `!== undefined` (not ??) for the nullable fields so
      // clearing maxDiscount on a percentage is REJECTED instead of silently kept valid.
      assertValid({
        name: patch.name ?? cur.name,
        type: patch.type ?? cur.type,
        value: patch.value ?? cur.value,
        maxDiscount: patch.maxDiscount !== undefined ? patch.maxDiscount : cur.maxDiscount,
        minPurchase: patch.minPurchase !== undefined ? patch.minPurchase : cur.minPurchase,
        validUntil: patch.validUntil !== undefined ? patch.validUntil : cur.validUntil,
        onlyOfficialStore: patch.onlyOfficialStore ?? cur.onlyOfficialStore,
      });
      const row = await tx.couponV2.update({
        where: { id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
          ...(patch.type !== undefined ? { type: patch.type } : {}),
          ...(patch.value !== undefined ? { value: patch.value } : {}),
          ...(patch.maxDiscount !== undefined ? { maxDiscount: patch.maxDiscount } : {}),
          ...(patch.minPurchase !== undefined ? { minPurchase: patch.minPurchase } : {}),
          ...(patch.validUntil !== undefined ? { validUntil: patch.validUntil } : {}),
          ...(patch.onlyOfficialStore !== undefined
            ? { onlyOfficialStore: patch.onlyOfficialStore }
            : {}),
        },
        select: ITEM_SELECT,
      });
      return rowToCoupon(row);
    },
    client,
  );
}

/** Soft-delete (NUNCA hard-delete). Idempotent + RLS-scoped via updateMany. */
export async function archiveCoupon(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    (tx) =>
      tx.couponV2.updateMany({
        where: { id, accountId, archivedAt: null },
        data: { archivedAt: new Date() },
      }),
    client,
  );
}
