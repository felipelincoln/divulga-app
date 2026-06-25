// @divulga/api — tRPC CONTEXT.
//
// Assembles the `ctx` for EVERY request: implicit account (single-workspace, no
// auth) + the PrismaClient (@divulga/db) + the WIRED domain DEPS (notifications
// bound to the real module + the hub for SSE; shopee/transport for the actions).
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

import {
  emit as emitNotification,
  resolve as resolveNotification,
  hub as notificationHub,
  NOTIF_NOOP,
} from "@divulga/domain";
import type {
  NotificationsDeps,
  NotificationsPort,
  NotificationHub,
} from "@divulga/domain";

/**
 * Builds a `NotificationsPort` ALREADY BOUND to the account from the real
 * module's deps (`emit`/`resolve`). It's the narrow facade that the domain
 * emitters (revert, etc.) receive as an optional dep. Best-effort: does NOT
 * propagate throws — emitting a notification is a side effect, never a critical path.
 */
export function createNotificationsPort(
  deps: NotificationsDeps,
  accountId: string,
): NotificationsPort {
  return {
    async emit(e) {
      try {
        await emitNotification(deps, accountId, {
          type: e.type,
          entityRef: e.entityRef,
          severity: e.severity,
          title: e.title,
          body: e.body,
          dedupKey: e.dedupKey,
          payload: e.payload,
        });
      } catch {
        /* best-effort */
      }
    },
    async resolve(e) {
      try {
        await resolveNotification(deps, accountId, {
          type: e.type,
          entityRef: e.entityRef,
          dedupKey: e.dedupKey,
        });
      } catch {
        /* best-effort */
      }
    },
  };
}

/** Domain deps wired once and reused across requests (same process). */
export interface DomainDeps {
  /** Shared PrismaClient. */
  db: PrismaClient;
  /** REAL Shopee client (always real; built from the environment). */
  shopee: ShopeeClient;
  /** Notifications module deps (db + process hub). */
  notificationsDeps: NotificationsDeps;
  /** Notification event hub — source of the SSE /stream/notificacoes. */
  notificationHub: NotificationHub;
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
  const hub = overrides.notificationHub ?? notificationHub;
  const notificationsDeps: NotificationsDeps = overrides.notificationsDeps ?? {
    db,
    hub,
  };
  return { db, shopee, notificationsDeps, notificationHub: hub };
}

/** Context available in every procedure. */
export interface Context {
  /** Implicit account (single-workspace). NEVER comes from the client. */
  accountId: string;
  db: PrismaClient;
  shopee: ShopeeClient;
  /** Notifications module deps (for list/mark/count). */
  notificationsDeps: NotificationsDeps;
  /** Notifications port already bound to the account (for the domain actions). */
  notif: NotificationsPort;
  /** Event hub (SSE). */
  notificationHub: NotificationHub;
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
      notificationsDeps: deps.notificationsDeps,
      notif: createNotificationsPort(deps.notificationsDeps, accountId),
      notificationHub: deps.notificationHub,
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
export { NOTIF_NOOP, DEFAULT_ACCOUNT };
