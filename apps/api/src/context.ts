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

import { prisma as prismaSingleton, CONTA_PADRAO } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

import { criarShopeeDoEnv } from "@divulga/shopee";
import type { ShopeeClient } from "@divulga/shopee";

import {
  emitir as emitirNotificacao,
  resolver as resolverNotificacao,
  hub as notificacaoHub,
  NOTIF_NOOP,
} from "@divulga/domain";
import type {
  NotificacoesDeps,
  NotificacoesPort,
  NotificacaoHub,
} from "@divulga/domain";

/**
 * Constrói um `NotificacoesPort` JÁ LIGADO à conta a partir das deps do módulo
 * real (`emitir`/`resolver`). É a fachada estreita que os emissores do domínio
 * (reverter, etc.) recebem como dep opcional. Best-effort: NÃO propaga throw —
 * emitir notificação é efeito colateral, nunca caminho crítico.
 */
export function criarNotificacoesPort(
  deps: NotificacoesDeps,
  contaId: string,
): NotificacoesPort {
  return {
    async emitir(e) {
      try {
        await emitirNotificacao(deps, contaId, {
          tipo: e.tipo,
          entidadeRef: e.entidadeRef,
          severidade: e.severidade,
          titulo: e.titulo,
          corpo: e.corpo,
          dedupKey: e.dedupKey,
          payload: e.payload,
        });
      } catch {
        /* best-effort */
      }
    },
    async resolver(e) {
      try {
        await resolverNotificacao(deps, contaId, {
          tipo: e.tipo,
          entidadeRef: e.entidadeRef,
          dedupKey: e.dedupKey,
        });
      } catch {
        /* best-effort */
      }
    },
  };
}

/** Deps de domínio fiadas e reusadas entre requests (mesmo processo). */
export interface DepsDominio {
  /** PrismaClient compartilhado. */
  db: PrismaClient;
  /** Cliente Shopee REAL (sempre real; construído do ambiente). */
  shopee: ShopeeClient;
  /** Deps do módulo de notificações (db + hub do processo). */
  notificacoesDeps: NotificacoesDeps;
  /** Hub de eventos de notificação — fonte do SSE /stream/notificacoes. */
  notificacaoHub: NotificacaoHub;
}

/** Overrides p/ teste (injeta fakes sem subir infra). */
export interface CriarContextOpts {
  contaId?: string;
  deps?: Partial<DepsDominio>;
}

/** Constrói (uma vez) as deps de domínio default do processo. */
export function criarDepsDominio(overrides: Partial<DepsDominio> = {}): DepsDominio {
  const db = overrides.db ?? prismaSingleton;
  const shopee = overrides.shopee ?? criarShopeeDoEnv();
  const hub = overrides.notificacaoHub ?? notificacaoHub;
  const notificacoesDeps: NotificacoesDeps = overrides.notificacoesDeps ?? {
    db,
    hub,
  };
  return { db, shopee, notificacoesDeps, notificacaoHub: hub };
}

/** Contexto disponível em todo procedure. */
export interface Context {
  /** Conta implícita (single-workspace). NUNCA vem do cliente. */
  contaId: string;
  db: PrismaClient;
  shopee: ShopeeClient;
  /** Deps do módulo de notificações (p/ list/marcar/contar). */
  notificacoesDeps: NotificacoesDeps;
  /** Porta de notificações já ligada à conta (p/ as ações de domínio). */
  notif: NotificacoesPort;
  /** Hub de eventos (SSE). */
  notificacaoHub: NotificacaoHub;
  /** Idempotency-Key do header (mutations de efeito externo). Pode ser undefined. */
  idempotencyKey?: string;
  /** Acesso à request/reply Fastify quando houver (SSE/headers). */
  req?: FastifyRequest;
  res?: FastifyReply;
}

/** Lê o header Idempotency-Key (case-insensitive) da request, se houver. */
export function lerIdempotencyKey(req?: FastifyRequest): string | undefined {
  const raw = req?.headers["idempotency-key"];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === "string" ? raw : undefined;
}

/**
 * Fábrica do contexto por-request. Em produção o adapter Fastify passa
 * {req,res}; no smoke test passa-se `opts.deps` com fakes e nenhum req.
 */
export function makeCreateContext(deps: DepsDominio, contaIdPadrao = CONTA_PADRAO) {
  return function createContext(
    args: { req?: FastifyRequest; res?: FastifyReply } = {},
  ): Context {
    const contaId = contaIdPadrao;
    return {
      contaId,
      db: deps.db,
      shopee: deps.shopee,
      notificacoesDeps: deps.notificacoesDeps,
      notif: criarNotificacoesPort(deps.notificacoesDeps, contaId),
      notificacaoHub: deps.notificacaoHub,
      idempotencyKey: lerIdempotencyKey(args.req),
      req: args.req,
      res: args.res,
    };
  };
}

/** Atalho p/ testes: contexto completo com deps default+overrides, sem Fastify. */
export function criarContextDireto(opts: CriarContextOpts = {}): Context {
  const deps = criarDepsDominio(opts.deps);
  return makeCreateContext(deps, opts.contaId ?? CONTA_PADRAO)({});
}

// Reexporta p/ conveniência dos routers/ações.
export { NOTIF_NOOP, CONTA_PADRAO };
