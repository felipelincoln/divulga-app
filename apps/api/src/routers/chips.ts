// @divulga/api — router CHIPS / NÚMEROS (EXEMPLAR).
//
// 03-api-contratos §3. CRUD do slot de chip + ciclo de vida (enable/disable) +
// conexão por QR (connect/logout) + health agregado. A criação NÃO sobe socket
// (só cria o slot); o QR vem depois via connect → stream /stream/chips/:id/session.
//
// connect/logout dependem do TRANSPORTE vivo (criarTransporte + authStore +
// leaseGuard) que é runtime da orquestração: marcados // WIRE-RUNTIME. O resto
// (CRUD/enable/disable/health) é Prisma direto sob withConta.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const jitterInput = z
  .object({
    minMs: z.number().int().min(0),
    maxMs: z.number().int().min(0),
  })
  .refine((j: { minMs: number; maxMs: number }) => j.maxMs >= j.minMs, {
    message: "jitter.maxMs deve ser >= minMs",
  });

const createChipInput = z.object({
  label: z.string().min(1),
  dailyLimit: z.number().int().positive().optional(),
  jitter: jitterInput.optional(),
  warmupOn: z.boolean().optional(),
});

const editChipInput = z.object({
  id: z.string().uuid(),
  label: z.string().min(1).optional(),
  dailyLimit: z.number().int().positive().optional(),
  jitter: jitterInput.optional(),
  warmupOn: z.boolean().optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const chipsRouter = router({
  // ── LISTA ──────────────────────────────────────────────────────────────────
  list: publicProcedure.query(async ({ ctx }) => {
    const rows = await withAccount(
      ctx.accountId,
      (tx) =>
        tx.chip.findMany({
          where: { accountId: ctx.accountId, state: { not: "arquivado" } },
          orderBy: { createdAt: "desc" },
        }),
      ctx.db,
    );
    return { items: rows };
  }),

  // ── DETALHE ──────────────────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await withAccount(
        ctx.accountId,
        (tx) => tx.chip.findUnique({ where: { id: input.id } }),
        ctx.db,
      );
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "chip não encontrado" });
      return c;
    }),

  // ── CRIA SLOT (sem QR ainda) ─────────────────────────────────────────────────
  create: publicProcedure.input(createChipInput).mutation(async ({ ctx, input }) => {
    return withAccount(
      ctx.accountId,
      (tx) =>
        tx.chip.create({
          data: {
            accountId: ctx.accountId,
            label: input.label,
            ...(input.dailyLimit !== undefined && {
              dailyLimit: input.dailyLimit,
              effectiveLimitToday: input.dailyLimit,
            }),
            ...(input.jitter && {
              jitterMinMs: input.jitter.minMs,
              jitterMaxMs: input.jitter.maxMs,
            }),
            ...(input.warmupOn !== undefined && {
              warmupOn: input.warmupOn,
              rampState: input.warmupOn ? "aquecendo" : "aquecido",
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── EDITA CONFIG ─────────────────────────────────────────────────────────────
  update: publicProcedure.input(editChipInput).mutation(async ({ ctx, input }) => {
    return withAccount(
      ctx.accountId,
      (tx) =>
        tx.chip.update({
          where: { id: input.id },
          data: {
            ...(input.label !== undefined && { label: input.label }),
            ...(input.dailyLimit !== undefined && { dailyLimit: input.dailyLimit }),
            ...(input.jitter && {
              jitterMinMs: input.jitter.minMs,
              jitterMaxMs: input.jitter.maxMs,
            }),
            // desligar aquecimento marca o chip como aquecido (orquestracao-chips).
            ...(input.warmupOn !== undefined && {
              warmupOn: input.warmupOn,
              ...(input.warmupOn ? {} : { rampState: "aquecido" as const }),
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── ENABLE / DISABLE (ciclo de vida) ────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.chip.update({
            where: { id: input.id },
            data: { state: "ativo", disabledAt: null },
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
          tx.chip.update({
            where: { id: input.id },
            data: { state: "desabilitado", disabledAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── DELETE (descarta cred cifrada) = arquivar ───────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        async (tx) => {
          // descarta a credencial cifrada (chip_auth) e arquiva o slot.
          await tx.chipAuth.deleteMany({ where: { chipId: input.id } });
          return tx.chip.update({
            where: { id: input.id },
            data: { state: "arquivado", archivedAt: new Date(), sessionState: "deslogado" },
          });
        },
        ctx.db,
      );
    }),

  // ── CONNECT (inicia pareamento; QR sai pelo stream) ─────────────────────────
  // WIRE-RUNTIME: sobe o socket via criarTransporte({kind, authStore, leaseGuard,
  // chip_id, echoGuard}) e liga onQr/onOpen/onLoggedOut → sseBus.publicar(
  // Topicos.chipSession(id), ...). A camada de transporte/sessão da orquestração
  // dona do socket faz a fiação; aqui só marcamos o slot como pareando.
  connect: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        async (tx) => {
          // Idempotente: NÃO reinicia uma sessão já aberta. O connect só SINALIZA
          // o supervisor a parear um chip desconectado; clobberar qr_pendente sobre
          // um socket vivo apenas desincroniza o DB (o socket não reinicia).
          const current = await tx.chip.findUniqueOrThrow({
            where: { id: input.id },
            select: { sessionState: true },
          });
          if (current.sessionState === "aberto") {
            return { started: false, alreadyConnected: true, chipId: input.id };
          }
          await tx.chip.update({
            where: { id: input.id },
            data: { sessionState: "qr_pendente" },
          });
          // WIRE-RUNTIME: o supervisor sobe o socket e dispara onQr no pareamento.
          return { started: true, alreadyConnected: false, chipId: input.id };
        },
        ctx.db,
      );
    }),

  // ── LOGOUT (descarta cred) ───────────────────────────────────────────────────
  logout: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await withAccount(
        ctx.accountId,
        async (tx) => {
          await tx.chipAuth.deleteMany({ where: { chipId: input.id } });
          await tx.chip.update({
            where: { id: input.id },
            data: { sessionState: "deslogado", phone: null },
          });
        },
        ctx.db,
      );
      // WIRE-RUNTIME: transporte.logout() — fecha socket e descarta cred viva.
      return { logged_out: true, chipId: input.id };
    }),

  // ── HEALTH (console do operador) ────────────────────────────────────────────
  // por_chip (saldo/limite/aquecimento/sessão) + fila + cota_conta. Saldo e
  // profundidade de fila vêm da orquestração: parte é WIRE-RUNTIME (idade head-of-
  // line); o que está em tabela já é lido.
  health: publicProcedure.query(async ({ ctx }) => {
    const today = new Date();
    return withAccount(
      ctx.accountId,
      async (tx) => {
        const chips = await tx.chip.findMany({
          where: { accountId: ctx.accountId, state: { not: "arquivado" } },
          include: {
            dailyBalances: {
              where: { day: new Date(today.toISOString().slice(0, 10)) },
              take: 1,
            },
          },
        });
        const account = await tx.account.findUnique({ where: { id: ctx.accountId } });
        const depth = await tx.job.count({
          where: { accountId: ctx.accountId, state: "pendente" },
        });

        const perChip = chips.map((c) => {
          const balance = c.dailyBalances[0];
          const effectiveLimit = balance?.effectiveLimit ?? c.effectiveLimitToday;
          const consumed = balance?.consumed ?? 0;
          return {
            id: c.id,
            label: c.label,
            balance: Math.max(effectiveLimit - consumed, 0),
            effectiveLimit,
            warmupState: c.rampState,
            sessionStatus: c.sessionState,
            // WIRE-RUNTIME: contador de reconexões (métrica de runtime do socket).
            reconnections: 0,
          };
        });

        return {
          perChip,
          queue: {
            depth,
            // WIRE-RUNTIME: idade head-of-line (vem do reaper/orquestração).
            headOfLineAgeSec: null as number | null,
          },
          accountQuota: {
            used: perChip.reduce((s, c) => s + (c.effectiveLimit - c.balance), 0),
            cap: account?.accountCap ?? null,
          },
        };
      },
      ctx.db,
    );
  }),
});
