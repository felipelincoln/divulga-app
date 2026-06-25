// @divulga/api — LIBRARY router: coupons + templates + variables.
//
// 03-api-contratos §5 and §6. Nested sub-routers (coupons/templates/variables)
// to match the REST paths. Follows the PATTERN of campaigns.ts/chips.ts:
//  - account_id NEVER comes from the input — derived from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS).
//  - paginated lists → { items, nextCursor } (keyset by id desc).
//  - DELETE = archive (soft); NEVER hard-delete (06-ciclo-vida).
//  - enable/disable = lifecycle (active/disabled state + disabledAt).
//
// Simple CRUD = Prisma directly under withAccount. The assembly ACTIONS (validate
// / preview / tags) use READY-MADE domain functions: validateTemplate (parser),
// buildPost (hermetic render with a sample product+coupon).

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount, Prisma } from "@divulga/db";
import {
  validateTemplate as validateTemplateDomain,
  buildPost,
  PREVIEW_DEFAULT,
  InvalidProductError,
  MalformedTemplateError,
} from "@divulga/domain";
import type {
  Coupon as CouponAssembly,
  PreviewConfig,
  CanonicalProduct,
  VariableLib,
} from "@divulga/domain";

import { router, publicProcedure } from "../trpc.js";

// ─────────────────────────────────────────────────────────────────────────────
// Common schemas
// ─────────────────────────────────────────────────────────────────────────────

const cursorInput = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const statusInactiveActive = z.enum(["active", "inactive"]);

// System tags (mirrors buildPost.SYSTEM_TAGS / 03-api §6 /templates/tags).
const SYSTEM_TAGS = [
  "product_name",
  "preco",
  "price_with_coupon",
  "cupom",
  "coupon_link",
  "product_link",
] as const;

// ═════════════════════════════════════════════════════════════════════════════
// COUPONS (03-api §5) — CRUD + enable/disable. Percentage REQUIRES discount cap.
// ═════════════════════════════════════════════════════════════════════════════

const couponBase = z.object({
  code: z.string().min(1),
  type: z.enum(["fixed_reais", "percentage"]),
  value: z.number().positive(),
  discountCap: z.number().positive().nullish(),
  shopIdRestriction: z.union([z.string(), z.number()]).nullish(),
  minPurchase: z.number().positive().nullish(),
  validFrom: z.string().datetime().nullish(),
  validUntil: z.string().datetime().nullish(),
});

// Domain rule (montagem-do-post.md §Cupom): a percentage without a cap is invalid.
const requireCapOnPercent = (
  c: { type: string; discountCap?: number | null },
  ctx: z.RefinementCtx,
) => {
  if (c.type === "percentage" && (c.discountCap === undefined || c.discountCap === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "cupom percentual exige teto_desconto",
      path: ["tetoDesconto"],
    });
  }
};

const createCouponInput = couponBase.superRefine(requireCapOnPercent);

const editCouponInput = couponBase
  .partial()
  .extend({ id: z.string().uuid() })
  .superRefine((c, ctx) => {
    // only validate the type/cap pair when BOTH arrive in the patch (partial edit).
    if (c.type !== undefined) requireCapOnPercent(c as never, ctx);
  });

/** Converts opaque BigInt-string/number from the front → Prisma BigInt. */
function toBigIntOpt(v: string | number | null | undefined): bigint | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return BigInt(v);
}

/** Converts number → Prisma.Decimal (or preserves null/undefined). */
function toDecimalOpt(v: number | null | undefined): Prisma.Decimal | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return new Prisma.Decimal(v);
}

/** Converts ISO-string → Date (or preserves null/undefined). */
function toDateOpt(v: string | null | undefined): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return new Date(v);
}

const couponsRouter = router({
  // ── LIST ────────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.extend({ status: statusInactiveActive.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.coupon.findMany({
            where: {
              accountId: ctx.accountId,
              state: { not: "archived" },
              ...(input?.status ? { status: input.status } : {}),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return { items, nextCursor: hasMore ? items[items.length - 1]!.id : undefined };
    }),

  // ── DETAIL ───────────────────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await withAccount(
        ctx.accountId,
        (tx) => tx.coupon.findUnique({ where: { id: input.id } }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "cupom não encontrado" });
      return c;
    }),

  // ── CREATE ───────────────────────────────────────────────────────────────────
  create: publicProcedure.input(createCouponInput).mutation(async ({ ctx, input }) => {
    return withAccount(
      ctx.accountId,
      (tx) =>
        tx.coupon.create({
          data: {
            accountId: ctx.accountId,
            code: input.code,
            type: input.type,
            value: new Prisma.Decimal(input.value),
            discountCap: toDecimalOpt(input.discountCap) ?? null,
            shopIdRestriction: toBigIntOpt(input.shopIdRestriction) ?? null,
            minPurchase: toDecimalOpt(input.minPurchase) ?? null,
            validFrom: toDateOpt(input.validFrom) ?? null,
            validUntil: toDateOpt(input.validUntil) ?? null,
          },
        }),
      ctx.db,
    );
  }),

  // ── EDIT ─────────────────────────────────────────────────────────────────────
  update: publicProcedure.input(editCouponInput).mutation(async ({ ctx, input }) => {
    const { id, ...rest } = input;
    return withAccount(
      ctx.accountId,
      (tx) =>
        tx.coupon.update({
          where: { id },
          data: {
            ...(rest.code !== undefined && { code: rest.code }),
            ...(rest.type !== undefined && { type: rest.type }),
            ...(rest.value !== undefined && { value: new Prisma.Decimal(rest.value) }),
            ...(rest.discountCap !== undefined && { discountCap: toDecimalOpt(rest.discountCap) }),
            ...(rest.shopIdRestriction !== undefined && {
              shopIdRestriction: toBigIntOpt(rest.shopIdRestriction),
            }),
            ...(rest.minPurchase !== undefined && { minPurchase: toDecimalOpt(rest.minPurchase) }),
            ...(rest.validFrom !== undefined && { validFrom: toDateOpt(rest.validFrom) }),
            ...(rest.validUntil !== undefined && { validUntil: toDateOpt(rest.validUntil) }),
          },
        }),
      ctx.db,
    );
  }),

  // ── DELETE = ARCHIVE (soft) ──────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.coupon.update({
            where: { id: input.id },
            data: { state: "archived", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE (manual active/inactive status) ────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.coupon.update({
            where: { id: input.id },
            data: { status: "active", state: "active", disabledAt: null },
          }),
        ctx.db,
      );
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.coupon.update({
            where: { id: input.id },
            data: { status: "inactive", state: "disabled", disabledAt: new Date() },
          }),
        ctx.db,
      );
    }),
});

// ═════════════════════════════════════════════════════════════════════════════
// TEMPLATES (03-api §6) — CRUD + enable/disable + validate + preview + tags.
// ═════════════════════════════════════════════════════════════════════════════

const createTemplateInput = z.object({
  name: z.string().min(1),
  body: z.string(),
});

const editTemplateInput = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).optional(),
  body: z.string().optional(),
});

// Sample product/coupon for the preview (03-api §6 /templates/preview).
const sampleProductInput = z
  .object({
    shopId: z.union([z.string(), z.number()]).optional(),
    itemId: z.union([z.string(), z.number()]).optional(),
    name: z.string().nullish(),
    price: z.number().nullish(),
    safeImage: z.string().nullish(),
    degraded: z.boolean().optional(),
  })
  .optional();

const sampleCouponInput = z
  .object({
    type: z.enum(["fixed_reais", "percentage"]),
    value: z.number(),
    discountCap: z.number().nullish(),
    code: z.string(),
    shopIdRestriction: z.union([z.string(), z.number()]).nullish(),
    minPurchase: z.number().nullish(),
    validFrom: z.string().datetime().nullish(),
    validUntil: z.string().datetime().nullish(),
    active: z.boolean().optional(),
  })
  .nullish();

const previewTemplateInput = z.object({
  body: z.string(),
  sampleProduct: sampleProductInput,
  sampleCoupon: sampleCouponInput,
  preview: z
    .object({
      title: z.boolean().optional(),
      description: z.boolean().optional(),
      image: z.enum(["original", "landscape"]).optional(),
      backgroundColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
    })
    .optional(),
  mode: z.enum(["card", "media"]).optional(),
});

// Default sample product (card "how it'll look on WhatsApp" without user data).
const DEFAULT_SAMPLE_PRODUCT: CanonicalProduct = {
  shopId: 123456,
  itemId: 987654,
  name: "Fone Bluetooth XYZ",
  price: 99.9,
  safeImage: "https://exemplo/imagem-produto.jpg",
  degraded: false,
};

const templatesRouter = router({
  // ── LIST ────────────────────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.template.findMany({
            where: { accountId: ctx.accountId, state: { not: "archived" } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return { items, nextCursor: hasMore ? items[items.length - 1]!.id : undefined };
    }),

  // ── DETAIL ───────────────────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const t = await withAccount(
        ctx.accountId,
        (tx) => tx.template.findUnique({ where: { id: input.id } }),
        ctx.db,
      );
      if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "template não encontrado" });
      return t;
    }),

  // ── CREATE (only persists if the body is valid — balanced block) ────────────
  create: publicProcedure.input(createTemplateInput).mutation(async ({ ctx, input }) => {
    const v = validateTemplateDomain(input.body);
    if (!v.valid) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `template inválido: ${v.reason}` });
    }
    return withAccount(
      ctx.accountId,
      (tx) =>
        tx.template.create({
          data: { accountId: ctx.accountId, name: input.name, body: input.body, validated: true },
        }),
      ctx.db,
    );
  }),

  // ── EDIT (re-validates + bumps version when the body changes) ───────────────
  update: publicProcedure.input(editTemplateInput).mutation(async ({ ctx, input }) => {
    const bodyChanges = input.body !== undefined;
    if (bodyChanges) {
      const v = validateTemplateDomain(input.body!);
      if (!v.valid) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `template inválido: ${v.reason}` });
      }
    }
    return withAccount(
      ctx.accountId,
      (tx) =>
        tx.template.update({
          where: { id: input.id },
          data: {
            ...(input.name !== undefined && { name: input.name }),
            ...(bodyChanges && {
              body: input.body!,
              validated: true,
              version: { increment: 1 },
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── DELETE = ARCHIVE (soft) ──────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.template.update({
            where: { id: input.id },
            data: { state: "archived", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE ─────────────────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.template.update({
            where: { id: input.id },
            data: { state: "active", disabledAt: null },
          }),
        ctx.db,
      );
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.template.update({
            where: { id: input.id },
            data: { state: "disabled", disabledAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── VALIDATE (POST /templates/validar) ──────────────────────────────────────
  // 03-api §6: { corpo } → { ok, erros:[{linha,msg}] }. Uses the domain's
  // validateTemplate (block parser). Persists nothing — it's the editor's gate.
  validate: publicProcedure
    .input(z.object({ body: z.string() }))
    .mutation(({ input }) => {
      const v = validateTemplateDomain(input.body);
      if (v.valid) return { ok: true as const, errors: [] as Array<{ row: number; msg: string }> };
      return { ok: false as const, errors: [{ row: 1, msg: v.reason }] };
    }),

  // ── PREVIEW (POST /templates/preview) ───────────────────────────────────────
  // 03-api §6: { corpo, produto_exemplo?, cupom_exemplo? } → { post }. Live render
  // "how it'll look on WhatsApp" via buildPost (pure domain function).
  preview: publicProcedure
    .input(previewTemplateInput)
    .mutation(async ({ ctx, input }) => {
      // user's variables resolved for real (the editor's autocomplete matches the
      // preview: the template's $slug pulls a genuinely randomized value).
      const variablesRaw = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.variable.findMany({
            where: { accountId: ctx.accountId, state: "active" },
            include: { values: true },
          }),
        ctx.db,
      );
      const variables: VariableLib[] = variablesRaw.map((v) => ({
        slug: v.slug.replace(/^\$/, ""),
        values: v.values.map((x) => x.value),
      }));

      const pe = input.sampleProduct;
      const product: CanonicalProduct = pe
        ? {
            shopId: pe.shopId !== undefined ? BigInt(pe.shopId) : DEFAULT_SAMPLE_PRODUCT.shopId,
            itemId: pe.itemId !== undefined ? BigInt(pe.itemId) : DEFAULT_SAMPLE_PRODUCT.itemId,
            name: pe.name ?? DEFAULT_SAMPLE_PRODUCT.name,
            price: pe.price ?? DEFAULT_SAMPLE_PRODUCT.price,
            safeImage: pe.safeImage ?? DEFAULT_SAMPLE_PRODUCT.safeImage,
            degraded: pe.degraded ?? false,
          }
        : DEFAULT_SAMPLE_PRODUCT;

      const ce = input.sampleCoupon;
      const coupon: CouponAssembly | null = ce
        ? {
            type: ce.type,
            value: ce.value,
            discountCap: ce.discountCap ?? null,
            code: ce.code,
            shopIdRestriction:
              ce.shopIdRestriction === undefined || ce.shopIdRestriction === null
                ? null
                : BigInt(ce.shopIdRestriction),
            minPurchase: ce.minPurchase ?? null,
            validFrom: ce.validFrom ? new Date(ce.validFrom) : null,
            validUntil: ce.validUntil ? new Date(ce.validUntil) : null,
            active: ce.active ?? true,
          }
        : null;

      const preview: PreviewConfig = {
        title: input.preview?.title ?? PREVIEW_DEFAULT.title,
        description: input.preview?.description ?? PREVIEW_DEFAULT.description,
        image: input.preview?.image ?? PREVIEW_DEFAULT.image,
        backgroundColor: input.preview?.backgroundColor ?? PREVIEW_DEFAULT.backgroundColor,
      };

      try {
        const { post, templateVersion } = buildPost({
          jobId: "preview", // fixed seed → stable preview (deterministic randomization)
          product,
          link: "https://exemplo/produto",
          template: { body: input.body, version: 1 },
          variables,
          coupon,
          preview,
          mode: input.mode ?? "card",
        });
        return { post, templateVersion };
      } catch (err) {
        if (err instanceof MalformedTemplateError || err instanceof InvalidProductError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        throw err;
      }
    }),

  // ── TAGS (GET /templates/tags) ──────────────────────────────────────────────
  // System tags + user's $variables → editor autocomplete.
  tags: publicProcedure.query(async ({ ctx }) => {
    const vars = await withAccount(
      ctx.accountId,
      (tx) =>
        tx.variable.findMany({
          where: { accountId: ctx.accountId, state: "active" },
          select: { slug: true },
          orderBy: { slug: "asc" },
        }),
      ctx.db,
    );
    return {
      system: SYSTEM_TAGS.map((t) => `$${t}`),
      variables: vars.map((v) => (v.slug.startsWith("$") ? v.slug : `$${v.slug}`)),
    };
  }),
});

// ═════════════════════════════════════════════════════════════════════════════
// VARIABLES (03-api §6) — CRUD + enable/disable + values (variavel_valor).
// ═════════════════════════════════════════════════════════════════════════════

/** Normalizes the slug: ensures the `$` prefix (the UI uses $saudacao). */
function normalizeSlug(slug: string): string {
  const clean = slug.trim();
  return clean.startsWith("$") ? clean : `$${clean}`;
}

const createVariableInput = z.object({
  slug: z.string().min(1),
  values: z.array(z.string()).optional(),
});

const editVariableInput = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1).optional(),
  // if present, REPLACES the set of values (re-syncs variavel_valor).
  values: z.array(z.string()).optional(),
});

const variablesRouter = router({
  // ── LIST (with values) ──────────────────────────────────────────────────────
  list: publicProcedure
    .input(cursorInput.optional())
    .query(async ({ ctx, input }) => {
      const limit = input?.limit ?? 50;
      const rows = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.variable.findMany({
            where: { accountId: ctx.accountId, state: { not: "archived" } },
            include: { values: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
          }),
        ctx.db,
      );
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return { items, nextCursor: hasMore ? items[items.length - 1]!.id : undefined };
    }),

  // ── DETAIL (with values) ─────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const v = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.variable.findUnique({ where: { id: input.id }, include: { values: true } }),
        ctx.db,
      );
      if (!v) throw new TRPCError({ code: "NOT_FOUND", message: "variável não encontrada" });
      return v;
    }),

  // ── CREATE (slug unique per account + initial values) ───────────────────────
  create: publicProcedure.input(createVariableInput).mutation(async ({ ctx, input }) => {
    const slug = normalizeSlug(input.slug);
    return withAccount(
      ctx.accountId,
      (tx) =>
        tx.variable.create({
          data: {
            accountId: ctx.accountId,
            slug,
            ...(input.values && input.values.length > 0
              ? { values: { create: input.values.map((value) => ({ value })) } }
              : {}),
          },
          include: { values: true },
        }),
      ctx.db,
    );
  }),

  // ── EDIT (renames slug and/or re-syncs the set of values) ───────────────────
  update: publicProcedure.input(editVariableInput).mutation(async ({ ctx, input }) => {
    const { id, slug, values } = input;
    return withAccount(
      ctx.accountId,
      async (tx) => {
        // re-sync values if present in the input (replaces the whole set).
        if (values) {
          await tx.variableValue.deleteMany({ where: { variableId: id } });
          if (values.length > 0) {
            await tx.variableValue.createMany({
              data: values.map((value) => ({ variableId: id, value })),
            });
          }
        }
        return tx.variable.update({
          where: { id },
          data: { ...(slug !== undefined && { slug: normalizeSlug(slug) }) },
          include: { values: true },
        });
      },
      ctx.db,
    );
  }),

  // ── DELETE = ARCHIVE (soft) ──────────────────────────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.variable.update({
            where: { id: input.id },
            data: { state: "archived", archivedAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── ENABLE / DISABLE ─────────────────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.variable.update({
            where: { id: input.id },
            data: { state: "active", disabledAt: null },
          }),
        ctx.db,
      );
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.variable.update({
            where: { id: input.id },
            data: { state: "disabled", disabledAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── VALUES (variavel_valor) — list / add / remove ───────────────────────────
  values: router({
    list: publicProcedure
      .input(z.object({ variableId: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        const rows = await withAccount(
          ctx.accountId,
          (tx) =>
            tx.variableValue.findMany({
              where: { variableId: input.variableId },
              orderBy: { createdAt: "asc" },
            }),
          ctx.db,
        );
        return { items: rows };
      }),

    add: publicProcedure
      .input(z.object({ variableId: z.string().uuid(), value: z.string() }))
      .mutation(async ({ ctx, input }) => {
        return withAccount(
          ctx.accountId,
          (tx) =>
            tx.variableValue.create({
              data: { variableId: input.variableId, value: input.value },
            }),
          ctx.db,
        );
      }),

    remove: publicProcedure
      .input(z.object({ id: z.string().uuid() }))
      .mutation(async ({ ctx, input }) => {
        await withAccount(
          ctx.accountId,
          (tx) => tx.variableValue.delete({ where: { id: input.id } }),
          ctx.db,
        );
        return { removed: true, id: input.id };
      }),
  }),
});

// ─────────────────────────────────────────────────────────────────────────────
// LIBRARY router (nested sub-routers).
// ─────────────────────────────────────────────────────────────────────────────

export const libraryRouter = router({
  coupons: couponsRouter,
  templates: templatesRouter,
  variables: variablesRouter,
});
