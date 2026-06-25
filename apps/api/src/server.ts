// @divulga/api — SERVER (Fastify + plugin tRPC + rotas SSE).
//
// `createServer()` monta o app COMPLETO mas NÃO sobe a porta — é importável por
// testes (smoke) e pelo runner. `index.ts` chama `.listen()` só quando executado
// direto.
//
// Montagem:
//  - fastifyTRPCPlugin sob /trpc, com createContext por-request (injeta
//    {req,res} → ctx.contaId/idempotencyKey/deps).
//  - registrarSse: as 4 rotas SSE (notificações JÁ FUNCIONAL via hub; chips/
//    disparos WIRE-RUNTIME via sseBus).
//  - errorHandler: mapeia erros não-tRPC p/ o envelope { error:{code,message} }.

import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import {
  fastifyTRPCPlugin,
  type CreateFastifyContextOptions,
} from "@trpc/server/adapters/fastify";

import { appRouter } from "./app.js";
import {
  createDomainDeps,
  makeCreateContext,
  type DomainDeps,
} from "./context.js";
import { registerSse, type SseBus } from "./sse.js";

// BigInt → string na serialização JSON. O adapter Fastify-tRPC usa JSON.stringify
// nativo (sem superjson transformer) e BigInt LANÇA "Do not know how to serialize
// a BigInt". Sem isto, qualquer row com coluna BigInt (Cupom.shopIdRestricao,
// ProdutoCanonico.shopId/itemId) retornada CRUA derruba o endpoint inteiro com
// 500. O front já aceita esses campos como string. Registro idempotente e global.
if (!("toJSON" in BigInt.prototype)) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (BigInt.prototype as any).toJSON = function (this: bigint): string {
    return this.toString();
  };
}

export interface CreateServerOpts {
  /** Override das deps de domínio (smoke test injeta fakes). */
  deps?: Partial<DomainDeps>;
  /** Barramento SSE (default: o do processo). */
  bus?: SseBus;
  /** Logger do Fastify (default: off em teste). */
  logger?: boolean;
  /** conta_id padrão (default: CONTA_PADRAO). */
  accountId?: string;
}

/**
 * Monta o Fastify com tRPC + SSE, SEM subir a porta. Devolve a instância pronta
 * p/ `.listen()` (index.ts) ou `.inject()` / caller (testes).
 */
export async function createServer(opts: CreateServerOpts = {}): Promise<FastifyInstance> {
  const deps = createDomainDeps(opts.deps);
  const createContext = makeCreateContext(deps, opts.accountId);

  const app = Fastify({
    logger: opts.logger ?? false,
    // body de mutations tRPC pode crescer (colagem de muitos links).
    bodyLimit: 5 * 1024 * 1024,
  });

  // Plugin tRPC sob /trpc. O adapter cria o ctx por-request com {req,res}.
  await app.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: {
      router: appRouter,
      createContext: ({ req, res }: CreateFastifyContextOptions) =>
        createContext({ req, res }),
      onError({ path, error }: { path?: string; error: Error }) {
        // log mínimo; o errorFormatter já estrutura o payload p/ o cliente.
        app.log.error({ path, err: error }, "trpc error");
      },
    },
  });

  // Rotas SSE (realtime).
  registerSse(app, { bus: opts.bus });

  // Healthcheck simples (liveness do processo).
  app.get("/health", () => ({ ok: true }));

  return app;
}

/** Exposto p/ os testes montarem um caller sem HTTP. */
export { appRouter };
export type { AppRouter } from "./app.js";
