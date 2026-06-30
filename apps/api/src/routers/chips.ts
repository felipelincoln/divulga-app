// @divulga/api — CHIPS / NUMBERS router (EXEMPLAR).
//
// 03-api-contratos §3. Chip slot CRUD + lifecycle (enable/disable) + QR
// connection (connect/logout) + aggregated health. Creation does NOT bring up a
// socket (only creates the slot); the QR comes later via connect → stream
// /stream/chips/:id/session.
//
// THIN CALLER: every record write/read is delegated to the chips STORE
// (@divulga/domain), the single owner of the chip + chip_auth tables — no Prisma
// here. connect/logout additionally drive the live TRANSPORT (socket bring-up /
// teardown) which is orchestration runtime: marked // WIRE-RUNTIME.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import {
  listChips,
  getChip,
  createChip,
  updateChip,
  enableChip,
  disableChip,
  archiveChip,
  deleteChip,
  markConnecting,
  discardSessionCred,
  listGroupCoverage,
  setPrimaryPin,
  listChipEvents,
  chipHealthRows,
} from "@divulga/domain";
import { fetchChipPhotoUrl } from "@divulga/workers";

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
    const items = await listChips(ctx.accountId, ctx.db);
    return { items };
  }),

  // ── DETAIL ───────────────────────────────────────────────────────────────────
  get: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const c = await getChip(ctx.accountId, input.id, ctx.db);
      if (!c) throw new TRPCError({ code: "NOT_FOUND", message: "chip não encontrado" });
      return c;
    }),

  // ── CREATE SLOT (no QR yet) ──────────────────────────────────────────────────
  create: publicProcedure.input(createChipInput).mutation(async ({ ctx, input }) => {
    return createChip(ctx.accountId, input, ctx.db);
  }),

  // ── EDIT CONFIG ──────────────────────────────────────────────────────────────
  update: publicProcedure.input(editChipInput).mutation(async ({ ctx, input }) => {
    return updateChip(ctx.accountId, input, ctx.db);
  }),

  // ── ENABLE / DISABLE (lifecycle) ────────────────────────────────────────────
  enable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return enableChip(ctx.accountId, input.id, ctx.db);
    }),

  disable: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return disableChip(ctx.accountId, input.id, ctx.db);
    }),

  // ── ARCHIVE (soft; discards encrypted cred, keeps the row + history) ─────────
  remove: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return archiveChip(ctx.accountId, input.id, ctx.db);
    }),

  // ── DELETE (HARD; removes the chip + its records — by design, not preserved) ─
  delete: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await deleteChip(ctx.accountId, input.id, ctx.db);
      return { deleted: true, id: input.id };
    }),

  // ── CONNECT (starts pairing; QR comes out via the stream) ───────────────────
  // WIRE-RUNTIME: the supervisor brings up the socket via createTransport({kind,
  // authStore, leaseGuard, chip_id, echoGuard}) and wires onQr/onOpen/onLoggedOut →
  // sseBus.publish(Topics.chipSession(id), ...). Here we only mark the slot pairing
  // (markConnecting is idempotent: it does NOT restart an already-open session).
  connect: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return markConnecting(ctx.accountId, input.id, ctx.db);
    }),

  // ── LOGOUT (discards cred) ───────────────────────────────────────────────────
  logout: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await discardSessionCred(ctx.accountId, input.id, ctx.db);
      // WIRE-RUNTIME: transport.logout() — closes the socket and discards the live cred.
      return { logged_out: true, chipId: input.id };
    }),

  // ── HEALTH (operator console) ───────────────────────────────────────────────
  // per_chip (balance/limit/warmup/session) + queue + account_quota. Balance keyed
  // by the day in the account tz (chipHealthRows) so it matches the writer.
  health: publicProcedure.query(async ({ ctx }) => {
    return chipHealthRows(ctx.accountId, ctx.db);
  }),

  // ── COVERAGE (the Cobertura screen) ─────────────────────────────────────────
  // Per dispatch-eligible group: its PRIMARY chip + the member pool (any of whom
  // covers when the primary is down) + a live status. Read-only; the assignment is
  // owned by the Assigner.
  coverage: publicProcedure.query(async ({ ctx }) => {
    const items = await listGroupCoverage(ctx.accountId, ctx.db);
    return { items };
  }),

  // ── SET PRIMARY (manual hard pin) ───────────────────────────────────────────
  // Pins a group's primary chip (chipId=null clears it → back to auto). The Assigner
  // forces the pinned chip when eligible; the member pool still covers if it drops.
  setPrimary: publicProcedure
    .input(
      z.object({
        groupId: z.string().uuid(),
        chipId: z.string().uuid().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await setPrimaryPin(ctx.accountId, input.groupId, input.chipId, ctx.db);
      return { groupId: input.groupId, pinnedChipId: input.chipId };
    }),

  // ── REGISTROS (per-chip activity log) ───────────────────────────────────────
  // Newest-first, keyset-paginated. Optional chipId filter. type carries the event
  // (session_drop, send, warmup_step…); detail the human reason.
  events: publicProcedure
    .input(
      z.object({
        chipIds: z.array(z.string().uuid()).optional(),
        types: z
          .array(
            z.enum([
              "session_open",
              "session_qr",
              "session_reconnect",
              "session_drop",
              "session_logged_out",
              "session_parked",
              "membership_sync",
              "group_left",
              "send",
              "warmup_step",
              "limit_reached",
              "config_change",
              "enabled",
              "disabled",
            ])
          )
          .optional(),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      return listChipEvents(ctx.accountId, input, ctx.db);
    }),

  // ── PHOTO (the number's own WhatsApp avatar; on-demand via the live socket) ──
  // null when not connected in this process / no picture — the web shows initials.
  photo: publicProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const url = await fetchChipPhotoUrl(ctx.accountId, input.id);
      return { url };
    }),
});
