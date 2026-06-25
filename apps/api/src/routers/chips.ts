// @divulga/api — CHIPS / NUMBERS router (EXEMPLAR).
//
// 03-api-contratos §3. Chip slot CRUD + lifecycle (enable/disable) + QR
// connection (connect/logout) + aggregated health. Creation does NOT bring up a
// socket (only creates the slot); the QR comes later via connect → stream
// /stream/chips/:id/session.
//
// connect/logout depend on the live TRANSPORT (createTransport + authStore +
// leaseGuard) which is orchestration runtime: marked // WIRE-RUNTIME. The rest
// (CRUD/enable/disable/health) is direct Prisma under withAccount.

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
  // ── LIST ─────────────────────────────────────────────────────────────────
  list: publicProcedure.query(async ({ ctx }) => {
    const rows = await withAccount(
      ctx.accountId,
      (tx) =>
        tx.chip.findMany({
          where: { accountId: ctx.accountId, state: { not: "archived" } },
          orderBy: { createdAt: "desc" },
        }),
      ctx.db,
    );
    return { items: rows };
  }),

  // ── DETAIL ───────────────────────────────────────────────────────────────────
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

  // ── CREATE SLOT (no QR yet) ──────────────────────────────────────────────────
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
              rampState: input.warmupOn ? "warming" : "warmed",
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── EDIT CONFIG ──────────────────────────────────────────────────────────────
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
            // turning off warmup marks the chip as warmed (orquestracao-chips).
            ...(input.warmupOn !== undefined && {
              warmupOn: input.warmupOn,
              ...(input.warmupOn ? {} : { rampState: "warmed" as const }),
            }),
          },
        }),
      ctx.db,
    );
  }),

  // ── ENABLE / DISABLE (lifecycle) ────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        (tx) =>
          tx.chip.update({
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
          tx.chip.update({
            where: { id: input.id },
            data: { state: "disabled", disabledAt: new Date() },
          }),
        ctx.db,
      );
    }),

  // ── DELETE (discards encrypted cred) = archive ──────────────────────────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        async (tx) => {
          // discards the encrypted credential (chip_auth) and archives the slot.
          await tx.chipAuth.deleteMany({ where: { chipId: input.id } });
          return tx.chip.update({
            where: { id: input.id },
            data: { state: "archived", archivedAt: new Date(), sessionState: "logged_out" },
          });
        },
        ctx.db,
      );
    }),

  // ── CONNECT (starts pairing; QR comes out via the stream) ───────────────────
  // WIRE-RUNTIME: brings up the socket via createTransport({kind, authStore,
  // leaseGuard, chip_id, echoGuard}) and wires onQr/onOpen/onLoggedOut →
  // sseBus.publish(Topics.chipSession(id), ...). The orchestration's
  // transport/session layer that owns the socket does the wiring; here we only
  // mark the slot as pairing.
  connect: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return withAccount(
        ctx.accountId,
        async (tx) => {
          // Idempotent: does NOT restart an already-open session. connect only
          // SIGNALS the supervisor to pair a disconnected chip; clobbering
          // qr_pending over a live socket just desyncs the DB (the socket doesn't
          // restart).
          const current = await tx.chip.findUniqueOrThrow({
            where: { id: input.id },
            select: { sessionState: true },
          });
          if (current.sessionState === "open") {
            return { started: false, alreadyConnected: true, chipId: input.id };
          }
          await tx.chip.update({
            where: { id: input.id },
            data: { sessionState: "qr_pending" },
          });
          // WIRE-RUNTIME: the supervisor brings up the socket and fires onQr on pairing.
          return { started: true, alreadyConnected: false, chipId: input.id };
        },
        ctx.db,
      );
    }),

  // ── LOGOUT (discards cred) ───────────────────────────────────────────────────
  logout: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await withAccount(
        ctx.accountId,
        async (tx) => {
          await tx.chipAuth.deleteMany({ where: { chipId: input.id } });
          await tx.chip.update({
            where: { id: input.id },
            data: { sessionState: "logged_out", phone: null },
          });
        },
        ctx.db,
      );
      // WIRE-RUNTIME: transport.logout() — closes the socket and discards the live cred.
      return { logged_out: true, chipId: input.id };
    }),

  // ── HEALTH (operator console) ───────────────────────────────────────────────
  // per_chip (balance/limit/warmup/session) + queue + account_quota. Balance and
  // queue depth come from orchestration: part is WIRE-RUNTIME (head-of-line age);
  // what's in a table is already read.
  health: publicProcedure.query(async ({ ctx }) => {
    const today = new Date();
    return withAccount(
      ctx.accountId,
      async (tx) => {
        const chips = await tx.chip.findMany({
          where: { accountId: ctx.accountId, state: { not: "archived" } },
          include: {
            dailyBalances: {
              where: { day: new Date(today.toISOString().slice(0, 10)) },
              take: 1,
            },
          },
        });
        const account = await tx.account.findUnique({ where: { id: ctx.accountId } });
        const depth = await tx.job.count({
          where: { accountId: ctx.accountId, state: "pending" },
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
            // WIRE-RUNTIME: reconnection counter (a socket runtime metric).
            reconnections: 0,
          };
        });

        return {
          perChip,
          queue: {
            depth,
            // WIRE-RUNTIME: head-of-line age (comes from the reaper/orchestration).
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
