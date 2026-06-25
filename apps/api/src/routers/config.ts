// @divulga/api — CONFIG router (account / workspace).
//
// 03-api-contratos §10. Follows the PATTERN of the exemplars (campaigns/chips):
//  - account_id NEVER comes from the input — it comes from ctx.accountId (single-workspace).
//  - every domain query runs under withAccount (per-account RLS).
//  - simple CRUD = Prisma directly under withAccount; no rebuilding deps.
//
// Areas:
//   get        → { timezone, cooldown_duration_sec, default_active_window?,
//                  redirector_domain? }  (reads the Account of the DEFAULT_ACCOUNT).
//   update     → PATCH (timezone defines the daily reset of the limits; cooldown in sec).
//   shopee.get        → { state, last_verification }  (NEVER returns the secret).
//   shopee.put        → { app_id, app_secret } — envelope encryption on the back
//                       (@divulga/crypto); app_secret is WRITE-ONLY.
//   shopee.healthCheck→ revalidates (fires the keys signal).
//   shopee.remove     → DELETE (discards the encrypted handle + zeroes state).
//
// SECRET: app_secret is write-only. AccountShopeeKey only stores `appSecretRef`
// (the serialized EncryptedBlob, the KMS envelope handle); GET never returns the
// secret nor the ref.

import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { withAccount } from "@divulga/db";
import { decrypt, encrypt, keyProviderFromEnv } from "@divulga/crypto";
import type { EncryptedBlob, KeyProvider } from "@divulga/crypto";
import { probeAccountKeys, transportFetch } from "@divulga/shopee";
import { invalidateShopeeAccount } from "@divulga/workers";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const windowInput = z
  .object({
    start: z.string().regex(/^\d{2}:\d{2}$/, "HH:MM"),
    end: z.string().regex(/^\d{2}:\d{2}$/, "HH:MM"),
  })
  .optional();

const editConfigInput = z.object({
  timezone: z.string().min(1).optional(),
  cooldownDurationSec: z.number().int().nonnegative().optional(),
  defaultActiveWindow: windowInput,
});

const putShopeeKeysInput = z.object({
  appId: z.string().min(1),
  appSecret: z.string().min(1),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Resolves the envelope KeyProvider (KMS via env). Lazy: only required when there
 * is actually a secret to encrypt (the keys PUT) — so the config GET/PATCH don't
 * depend on the KMS keys being configured.
 */
function keyProvider(): KeyProvider {
  return keyProviderFromEnv();
}

/** Flattens the active window (jsonb {hour_start,hour_end}) → { start, end } HH:MM. */
function windowToContract(
  raw: unknown,
): { start: string; end: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const j = raw as Record<string, unknown>;
  const hourStart = typeof j.hour_start === "number" ? j.hour_start : undefined;
  const hourEnd = typeof j.hour_end === "number" ? j.hour_end : undefined;
  if (hourStart === undefined || hourEnd === undefined) return undefined;
  const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return { start: hh(hourStart), end: hh(hourEnd) };
}

/** "HH:MM" → whole hour (the Account jsonb stores hour_start/hour_end in hours). */
function hourOf(hhmm: string): number {
  return Number(hhmm.slice(0, 2));
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const configRouter = router({
  // ── GET ACCOUNT CONFIG ───────────────────────────────────────────────────────
  get: publicProcedure.query(async ({ ctx }) => {
    const account = await withAccount(
      ctx.accountId,
      (tx) => tx.account.findUnique({ where: { id: ctx.accountId } }),
      ctx.db,
    );
    if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "conta não encontrada" });
    return {
      timezone: account.timezone,
      cooldownDurationSec: Math.round(account.cooldownDurationMs / 1000),
      defaultActiveWindow: windowToContract(account.chipsActiveWindow),
      // redirector_domain is not modeled on the Account today (it comes from the
      // redirect layer); we keep the field in the contract as null until the
      // SHOPEE/redirect track models it.
      redirectorDomain: null as string | null,
    };
  }),

  // ── PATCH CONFIG (timezone resets daily limits; cooldown in sec) ─────────────
  update: publicProcedure.input(editConfigInput).mutation(async ({ ctx, input }) => {
    const account = await withAccount(
      ctx.accountId,
      (tx) =>
        tx.account.update({
          where: { id: ctx.accountId },
          data: {
            ...(input.timezone !== undefined && { timezone: input.timezone }),
            ...(input.cooldownDurationSec !== undefined && {
              cooldownDurationMs: input.cooldownDurationSec * 1000,
            }),
            ...(input.defaultActiveWindow !== undefined && {
              chipsActiveWindow: {
                hour_start: hourOf(input.defaultActiveWindow.start),
                hour_end: hourOf(input.defaultActiveWindow.end),
              } as never,
            }),
          },
        }),
      ctx.db,
    );
    return {
      timezone: account.timezone,
      cooldownDurationSec: Math.round(account.cooldownDurationMs / 1000),
      defaultActiveWindow: windowToContract(account.chipsActiveWindow),
      redirectorDomain: null as string | null,
    };
  }),

  // ── SHOPEE KEYS (lifecycle — integracao-shopee) ─────────────────────────────
  shopee: router({
    // GET — status only; NEVER returns app_secret nor the encrypted handle.
    get: publicProcedure.query(async ({ ctx }) => {
      const key = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.accountShopeeKey.findFirst({
            where: { accountId: ctx.accountId },
            orderBy: { createdAt: "desc" },
          }),
        ctx.db,
      );
      if (!key) {
        return {
          state: "no_access" as const,
          appId: null as string | null,
          lastVerification: null as Date | null,
        };
      }
      return {
        state: key.state,
        // app_id is NOT a secret (the app's public identifier); the secret never leaves.
        appId: key.appId,
        lastVerification: key.healthCheckAt,
      };
    }),

    // PUT — write-only of the (app_id, app_secret) pair. Encrypts the secret via
    // envelope encryption (@divulga/crypto) and stores the serialized blob in
    // appSecretRef. Upsert per account: replaces the previous pair (one active
    // Shopee key per account).
    put: publicProcedure.input(putShopeeKeysInput).mutation(async ({ ctx, input }) => {
      let blob: ReturnType<typeof encrypt>;
      try {
        blob = encrypt(input.appSecret, keyProvider());
      } catch (err) {
        // KMS not configured → explicit server error (does not leak the secret).
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "não foi possível cifrar o app_secret (envelope/KMS indisponível): " +
            (err instanceof Error ? err.message : "error"),
        });
      }
      const appSecretRef = JSON.stringify(blob);

      const key = await withAccount(
        ctx.accountId,
        async (tx) => {
          const existing = await tx.accountShopeeKey.findFirst({
            where: { accountId: ctx.accountId },
            orderBy: { createdAt: "desc" },
          });
          // State reverts to `no_access` on write — becomes `active` only after
          // the health-check confirms (PUT only persists; revalidation is step 2).
          if (existing) {
            return tx.accountShopeeKey.update({
              where: { id: existing.id },
              data: {
                appId: input.appId,
                appSecretRef,
                state: "no_access",
                healthCheckAt: null,
              },
            });
          }
          return tx.accountShopeeKey.create({
            data: {
              accountId: ctx.accountId,
              appId: input.appId,
              appSecretRef,
              state: "no_access",
            },
          });
        },
        ctx.db,
      );
      return { id: key.id, state: key.state, appId: key.appId };
    }),

    // HEALTH-CHECK — a REAL probe signed with the ACCOUNT's keys, derives the real
    // state and fires the keys signal. (integracao-shopee §Ciclo de vida.)
    healthCheck: publicProcedure.mutation(async ({ ctx }) => {
      const key = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.accountShopeeKey.findFirst({
            where: { accountId: ctx.accountId },
            orderBy: { createdAt: "desc" },
          }),
        ctx.db,
      );
      if (!key) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "nenhuma chave Shopee configurada nesta conta",
        });
      }

      // (1) DECRYPT the appSecret in memory (never persisted/logged).
      const blob = JSON.parse(key.appSecretRef) as EncryptedBlob;
      const appSecret = decrypt(blob, keyProvider()).toString("utf8");

      // (2) Real PROBE signed with the account's keys. `null` = transient
      //     (5xx/network): does NOT demote — just stamps the verification, keeps the state.
      const realState = await probeAccountKeys(
        { appId: key.appId, appSecret },
        transportFetch(),
      );
      const newState = realState ?? key.state;

      const now = new Date();
      const updated = await withAccount(
        ctx.accountId,
        (tx) =>
          tx.accountShopeeKey.update({
            where: { id: key.id },
            data: { state: newState, healthCheckAt: now },
          }),
        ctx.db,
      );

      // The account's memoized ShopeeClient may have gone stale (state changed):
      // invalidate so the next conversion reflects the new state.
      invalidateShopeeAccount(ctx.accountId);

      // (3) TRANSITION active → non-active WHILE IN OPERATION → pauses + notifies
      //     ("reconnect your keys"). never-had-access is silent (generic default
      //     path). (integracao-shopee §Ciclo de vida.)
      if (key.state === "active" && newState !== "active") {
        await ctx.notif.emit({
          type: "shopee_keys_failed",
          entityRef: ctx.accountId,
        });
      }

      return {
        state: updated.state,
        lastVerification: updated.healthCheckAt,
      };
    }),

    // DELETE — discards the encrypted handle and zeroes the account's access.
    remove: publicProcedure.mutation(async ({ ctx }) => {
      await withAccount(
        ctx.accountId,
        (tx) => tx.accountShopeeKey.deleteMany({ where: { accountId: ctx.accountId } }),
        ctx.db,
      );
      return { removed: true };
    }),
  }),
});
