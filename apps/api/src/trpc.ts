// @divulga/api — INIT do tRPC.
//
// `initTRPC` ligado ao `Context`, com:
//  - errorFormatter: anexa o flatten do ZodError em `data.zodError` (a borda HTTP
//    devolve o envelope { error: { code, message, details } } — 03-api §Convenções).
//  - `router` / `publicProcedure`: blocos de construção dos routers.
//  - `efeitoExternoProcedure`: variante p/ as 3 mutations com efeito externo
//    (disparo rápido / forçar / reverter) que EXIGE Idempotency-Key (03-api
//    §Idempotência: header UUID gerado no cliente). Sem a chave → BAD_REQUEST.

import { initTRPC, TRPCError } from "@trpc/server";
import { ZodError } from "zod";

import type { Context } from "./context.js";

const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        // Zod → details estruturado p/ o front (campo a campo).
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
 * Middleware de IDEMPOTÊNCIA — só nas mutations de efeito externo (disparo /
 * forçar / reverter). Exige o header `Idempotency-Key`; injeta-o tipado e
 * NÃO-opcional no ctx p/ o resolver. A idempotência REAL (dedup do efeito) é
 * garantida no domínio (acao_forcar único, lote_reverter único, disparo_id =
 * idempotency-key) — aqui só impomos a presença da chave na borda.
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

/** Procedure p/ as 3 mutations de efeito externo (Idempotency-Key garantido). */
export const externalEffectProcedure = publicProcedure.use(requireIdempotencyKey);
