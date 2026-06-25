// @divulga/api — tRPC INIT.
//
// `initTRPC` bound to the `Context`, with:
//  - errorFormatter: attaches the ZodError flatten on `data.zodError` (the HTTP
//    edge returns the envelope { error: { code, message, details } } — 03-api §Convenções).
//  - `router` / `publicProcedure`: the routers' building blocks.
//  - `externalEffectProcedure`: variant for the 3 external-effect mutations
//    (quick blast / force / revert) that REQUIRE an Idempotency-Key (03-api
//    §Idempotência: a client-generated UUID header). Without the key → BAD_REQUEST.

import { initTRPC, TRPCError } from "@trpc/server";
import { ZodError } from "zod";

import type { Context } from "./context.js";

const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        // Zod → structured details for the front (field by field).
        zodError:
          error.cause instanceof ZodError ? error.cause.flatten() : null,
      },
    };
  },
});

export const router = t.router;
export const middleware = t.middleware;
export const publicProcedure = t.procedure;
export const mergeRouters = t.mergeRouters;
export const createCallerFactory = t.createCallerFactory;

/**
 * IDEMPOTENCY middleware — only on the external-effect mutations (blast / force /
 * revert). Requires the `Idempotency-Key` header; injects it typed and
 * NON-optional on the ctx for the resolver. REAL idempotency (effect dedup) is
 * guaranteed in the domain (unique acao_forcar, unique lote_reverter, disparo_id
 * = idempotency-key) — here we only enforce the key's presence at the edge.
 */
const requireIdempotencyKey = middleware(({ ctx, next }) => {
  const key = ctx.idempotencyKey;
  if (!key) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Idempotency-Key header obrigatório nesta operação.",
    });
  }
  return next({ ctx: { ...ctx, idempotencyKey: key } });
});

/** Procedure for the 3 external-effect mutations (Idempotency-Key guaranteed). */
export const externalEffectProcedure = publicProcedure.use(requireIdempotencyKey);
