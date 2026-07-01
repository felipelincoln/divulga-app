// @divulga/api — tRPC CONTEXT.
//
// Assembles the `ctx` for EVERY request: implicit account (single-workspace, no
// auth) + the PrismaClient (@divulga/db) + the REAL Shopee client for the actions.
// The routers and actions DON'T rebuild anything — they take it all from here.
//
// 03-api-contratos §Convenções: "conta_id é implícito no servidor (injetado por
// middleware). NUNCA viaja no body/query do cliente." → here it's injected ONCE.
//
// Testability: `createContext` accepts `overrides` so the smoke test can inject a
// test PrismaClient/Shopee without standing up infra. The product NEVER uses the
// override: the default is ALWAYS the REAL client (createShopeeFromEnv).

import type { FastifyReply, FastifyRequest } from "fastify";

import { prisma as prismaSingleton, DEFAULT_ACCOUNT } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

import { createShopeeFromEnv } from "@divulga/shopee";
import type { ShopeeClient } from "@divulga/shopee";

/** Domain deps wired once and reused across requests (same process). */
export interface DomainDeps {
  /** Shared PrismaClient. */
  db: PrismaClient;
  /** REAL Shopee client (always real; built from the environment). */
  shopee: ShopeeClient;
}

/** Overrides for tests (injects fakes without standing up infra). */
export interface CreateContextOpts {
  accountId?: string;
  deps?: Partial<DomainDeps>;
}

/** Builds (once) the process's default domain deps. */
export function createDomainDeps(overrides: Partial<DomainDeps> = {}): DomainDeps {
  const db = overrides.db ?? prismaSingleton;
  const shopee = overrides.shopee ?? createShopeeFromEnv();
  return { db, shopee };
}

/** Context available in every procedure. */
export interface Context {
  /** Implicit account (single-workspace). NEVER comes from the client. */
  accountId: string;
  db: PrismaClient;
  shopee: ShopeeClient;
  /** Idempotency-Key from the header (external-effect mutations). May be undefined. */
  idempotencyKey?: string;
  /** Access to the Fastify request/reply when present (SSE/headers). */
  req?: FastifyRequest;
  res?: FastifyReply;
}

/** Reads the Idempotency-Key header (case-insensitive) from the request, if any. */
export function readIdempotencyKey(req?: FastifyRequest): string | undefined {
  const raw = req?.headers["idempotency-key"];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === "string" ? raw : undefined;
}

/**
 * Per-request context factory. In production the Fastify adapter passes
 * {req,res}; in the smoke test `opts.deps` is passed with fakes and no req.
 */
export function makeCreateContext(deps: DomainDeps, defaultAccountId = DEFAULT_ACCOUNT) {
  return function createContext(
    args: { req?: FastifyRequest; res?: FastifyReply } = {},
  ): Context {
    const accountId = defaultAccountId;
    return {
      accountId,
      db: deps.db,
      shopee: deps.shopee,
      idempotencyKey: readIdempotencyKey(args.req),
      req: args.req,
      res: args.res,
    };
  };
}

/** Test shortcut: full context with default deps + overrides, no Fastify. */
export function createContextDirect(opts: CreateContextOpts = {}): Context {
  const deps = createDomainDeps(opts.deps);
  return makeCreateContext(deps, opts.accountId ?? DEFAULT_ACCOUNT)({});
}

// Re-exports for the convenience of the routers/actions.
export { DEFAULT_ACCOUNT };
