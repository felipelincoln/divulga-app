// @divulga/api — CONTEXTO tRPC.
//
// Monta o `ctx` de TODA request: conta implícita (single-workspace, sem auth) +
// o PrismaClient (@divulga/db) + as DEPS de domínio já FIADAS (notificações
// ligadas ao módulo real + o hub p/ SSE; shopee/transport p/ as ações). Os
// routers e as ações NÃO reconstroem nada — pegam tudo daqui.
//
// 03-api-contratos §Convenções: "conta_id é implícito no servidor (injetado por
// middleware). NUNCA viaja no body/query do cliente." → aqui é injetado UMA vez.
//
// Testabilidade: `createContext` aceita `overrides` p/ o smoke test injetar um
// PrismaClient/Shopee de teste sem subir infra. O produto NUNCA usa o override:
// o default é SEMPRE o cliente REAL (criarShopeeDoEnv).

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
 * Constrói um `NotificacoesPort` JÁ LIGADO à conta a partir das deps do módulo
 * real (`emitir`/`resolver`). É a fachada estreita que os emissores do domínio
 * (reverter, etc.) recebem como dep opcional. Best-effort: NÃO propaga throw —
 * emitir notificação é efeito colateral, nunca caminho crítico.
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

/** Deps de domínio fiadas e reusadas entre requests (mesmo processo). */
export interface DomainDeps {
  /** PrismaClient compartilhado. */
  db: PrismaClient;
  /** Cliente Shopee REAL (sempre real; construído do ambiente). */
  shopee: ShopeeClient;
  /** Deps do módulo de notificações (db + hub do processo). */
  notificationsDeps: NotificationsDeps;
  /** Hub de eventos de notificação — fonte do SSE /stream/notificacoes. */
  notificationHub: NotificationHub;
}

/** Overrides p/ teste (injeta fakes sem subir infra). */
export interface CreateContextOpts {
  accountId?: string;
  deps?: Partial<DomainDeps>;
}

/** Constrói (uma vez) as deps de domínio default do processo. */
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

/** Contexto disponível em todo procedure. */
export interface Context {
  /** Conta implícita (single-workspace). NUNCA vem do cliente. */
  accountId: string;
  db: PrismaClient;
  shopee: ShopeeClient;
  /** Deps do módulo de notificações (p/ list/marcar/contar). */
  notificationsDeps: NotificationsDeps;
  /** Porta de notificações já ligada à conta (p/ as ações de domínio). */
  notif: NotificationsPort;
  /** Hub de eventos (SSE). */
  notificationHub: NotificationHub;
  /** Idempotency-Key do header (mutations de efeito externo). Pode ser undefined. */
  idempotencyKey?: string;
  /** Acesso à request/reply Fastify quando houver (SSE/headers). */
  req?: FastifyRequest;
  res?: FastifyReply;
}

/** Lê o header Idempotency-Key (case-insensitive) da request, se houver. */
export function readIdempotencyKey(req?: FastifyRequest): string | undefined {
  const raw = req?.headers["idempotency-key"];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === "string" ? raw : undefined;
}

/**
 * Fábrica do contexto por-request. Em produção o adapter Fastify passa
 * {req,res}; no smoke test passa-se `opts.deps` com fakes e nenhum req.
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

/** Atalho p/ testes: contexto completo com deps default+overrides, sem Fastify. */
export function createContextDirect(opts: CreateContextOpts = {}): Context {
  const deps = createDomainDeps(opts.deps);
  return makeCreateContext(deps, opts.accountId ?? DEFAULT_ACCOUNT)({});
}

// Reexporta p/ conveniência dos routers/ações.
export { NOTIF_NOOP, DEFAULT_ACCOUNT };
