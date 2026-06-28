// @divulga/api — PRODUCTS (inventory) router.
//
// READ-ONLY view of the per-account product CATALOG. ALL logic lives in the inventory
// module (@divulga/domain) — the single owner of product_inventory; this router only
// validates input and delegates. account_id ALWAYS from ctx.accountId (RLS via
// withAccount inside the module); the wire item (BigInt/Decimal coercions, thumb URL) is
// built by the module, not here.

import { z } from "zod";

import { listInventory } from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  search: z.string().optional(),
  official: z.boolean().optional(),
  extra: z.boolean().optional(),
});

export const productsRouter = router({
  // Paginated product catalog, most-recently-sent first.
  list: publicProcedure
    .input(cursorInput.optional())
    .query(({ ctx, input }) =>
      listInventory(
        ctx.accountId,
        {
          cursor: input?.cursor,
          limit: input?.limit,
          search: input?.search,
          onlyOfficial: input?.official,
          onlyExtra: input?.extra,
        },
        ctx.db,
      ),
    ),
});
