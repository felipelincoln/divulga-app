// @divulga/api — COUPONS router. THIN CALLER over the domain coupons service (the
// single owner of the coupon table). CRUD + soft-delete (archive). The pure rules
// (apply math, pickBestCoupon) live in @divulga/contracts. Powers the Cupons screen
// + the campaign editor's eligible-coupon picker (assembly picks best per product).

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import {
  listCoupons,
  getCoupon,
  createCoupon,
  updateCoupon,
  archiveCoupon,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

const couponKind = z.enum(["fixed", "percentage"]);

const couponInput = z.object({
  name: z.string().min(1),
  type: couponKind,
  value: z.number().positive(),
  maxDiscount: z.number().positive().nullable().optional(),
  minPurchase: z.number().positive().nullable().optional(),
  validUntil: z.coerce.date().nullable().optional(),
  onlyOfficialStore: z.boolean().optional(),
});

export const couponsRouter = router({
  list: publicProcedure
    .input(
      z
        .object({
          cursor: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional(),
          search: z.string().optional(),
        })
        .optional()
    )
    .query(({ ctx, input }) => listCoupons(ctx.accountId, input ?? {}, ctx.db)),

  get: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const c = await getCoupon(ctx.accountId, input.id, ctx.db);
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "cupom não encontrado" });
      return c;
    }),

  create: publicProcedure
    .input(couponInput)
    .mutation(({ ctx, input }) => createCoupon(ctx.accountId, input, ctx.db)),

  update: publicProcedure
    .input(couponInput.partial().extend({ id: z.string().min(1) }))
    .mutation(({ ctx, input }) => {
      const { id, ...patch } = input;
      return updateCoupon(ctx.accountId, id, patch, ctx.db);
    }),

  remove: publicProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await archiveCoupon(ctx.accountId, input.id, ctx.db);
      return { archived: true, id: input.id };
    }),
});
