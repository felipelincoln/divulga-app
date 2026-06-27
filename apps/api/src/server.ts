// @divulga/api — SERVER (Fastify + tRPC plugin + SSE routes).
//
// `createServer()` assembles the COMPLETE app but does NOT bind the port — it's
// importable by tests (smoke) and the runner. `index.ts` calls `.listen()` only
// when executed directly.
//
// Assembly:
//  - fastifyTRPCPlugin under /trpc, with a per-request createContext (injects
//    {req,res} → ctx.accountId/idempotencyKey/deps).
//  - registerSse: the 4 SSE routes (notifications ALREADY FUNCTIONAL via hub;
//    chips/blasts WIRE-RUNTIME via sseBus).
//  - errorHandler: maps non-tRPC errors to the envelope { error:{code,message} }.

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

// BigInt → string in JSON serialization. The Fastify-tRPC adapter uses native
// JSON.stringify (no superjson transformer) and BigInt THROWS "Do not know how to
// serialize a BigInt". Without this, any row with a BigInt column
// (Coupon.shopIdRestriction, CanonicalProduct.shopId/itemId) returned RAW takes
// down the whole endpoint with a 500. The front already accepts these fields as
// strings. Idempotent, global registration.
if (!("toJSON" in BigInt.prototype)) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (BigInt.prototype as any).toJSON = function (this: bigint): string {
    return this.toString();
  };
}

export interface CreateServerOpts {
  /** Override for the domain deps (the smoke test injects fakes). */
  deps?: Partial<DomainDeps>;
  /** SSE bus (default: the process's own). */
  bus?: SseBus;
  /** Fastify logger (default: off in test). */
  logger?: boolean;
  /** default account_id (default: DEFAULT_ACCOUNT). */
  accountId?: string;
}

/**
 * Assembles Fastify with tRPC + SSE, WITHOUT binding the port. Returns the
 * instance ready for `.listen()` (index.ts) or `.inject()` / caller (tests).
 */
export async function createServer(opts: CreateServerOpts = {}): Promise<FastifyInstance> {
  const deps = createDomainDeps(opts.deps);
  const createContext = makeCreateContext(deps, opts.accountId);

  const app = Fastify({
    logger: opts.logger ?? false,
    // tRPC mutation bodies can grow (pasting many links).
    bodyLimit: 5 * 1024 * 1024,
    // httpBatchLink packs every batched query's procedure into the URL PATH
    // (`/trpc/groups.photo,groups.photo,...`). Fastify's default maxParamLength
    // (100) rejects a big batch → 404 "Route not found". Raise it so large page
    // batches (e.g. the lazy group avatars) resolve in a single request.
    maxParamLength: 15_000,
  });

  // tRPC plugin under /trpc. The adapter builds the per-request ctx with {req,res}.
  await app.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: {
      router: appRouter,
      createContext: ({ req, res }: CreateFastifyContextOptions) =>
        createContext({ req, res }),
      onError({ path, error }: { path?: string; error: Error }) {
        // minimal log; the errorFormatter already structures the payload for the client.
        app.log.error({ path, err: error }, "trpc error");
      },
    },
  });

  // SSE routes (realtime).
  registerSse(app, { bus: opts.bus });

  // Simple healthcheck (process liveness).
  app.get("/health", () => ({ ok: true }));

  return app;
}

/** Exposed so tests can build a caller without HTTP. */
export { appRouter };
export type { AppRouter } from "./app.js";
