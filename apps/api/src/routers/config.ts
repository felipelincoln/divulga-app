// @divulga/api — router CONFIG (conta / workspace).
//
// 03-api-contratos §10. Segue o PADRÃO dos exemplares (campanhas/chips):
//  - conta_id NUNCA vem do input — sai de ctx.contaId (single-workspace).
//  - toda query de domínio roda sob withConta (RLS por conta).
//  - CRUD simples = Prisma direto sob withConta; nada de reconstruir deps.
//
// Áreas:
//   get        → { fuso_horario, cooldown_duracao_seg, janela_ativa_padrao?,
//                  redirector_dominio? }  (lê a Conta da CONTA_PADRAO).
//   update     → PATCH (fuso define reset diário dos limites; cooldown em seg).
//   shopee.get        → { estado, ultima_verificacao }  (NUNCA devolve o secret).
//   shopee.put        → { app_id, app_secret } — envelope encryption no back
//                       (@divulga/crypto); o app_secret é WRITE-ONLY.
//   shopee.healthCheck→ revalida (dispara sinal de chaves).
//   shopee.remove     → DELETE (descarta o handle cifrado + zera estado).
//
// SEGREDO: o app_secret é write-only. ChaveShopeeConta só guarda
// `appSecretRef` (o EncryptedBlob serializado, handle do envelope KMS); o GET
// nunca devolve o secret nem o ref.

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
 * Resolve o KeyProvider do envelope (KMS via env). Lazy: só é exigido quando há
 * de fato um segredo a cifrar (PUT das chaves) — assim o GET/PATCH da config não
 * dependem das chaves KMS estarem configuradas.
 */
function keyProvider(): KeyProvider {
  return keyProviderFromEnv();
}

/** Achata a janela ativa (jsonb {hora_ini,hora_fim}) → { inicio, fim } HH:MM. */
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

/** "HH:MM" → hora inteira (jsonb da Conta guarda hora_ini/hora_fim em horas). */
function hourOf(hhmm: string): number {
  return Number(hhmm.slice(0, 2));
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const configRouter = router({
  // ── GET CONFIG DA CONTA ──────────────────────────────────────────────────────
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
      // redirector_dominio não é modelado na Conta hoje (vem da camada redirect);
      // mantemos o campo no contrato como null até a frente SHOPEE/redirect modelar.
      redirectorDomain: null as string | null,
    };
  }),

  // ── PATCH CONFIG (fuso reseta limites diários; cooldown em seg) ──────────────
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

  // ── CHAVES SHOPEE (ciclo de vida — integracao-shopee) ───────────────────────
  shopee: router({
    // GET — status só; NUNCA devolve app_secret nem o handle cifrado.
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
          state: "sem_acesso" as const,
          appId: null as string | null,
          lastVerification: null as Date | null,
        };
      }
      return {
        state: key.state,
        // app_id NÃO é segredo (identificador público do app); o secret nunca sai.
        appId: key.appId,
        lastVerification: key.healthCheckAt,
      };
    }),

    // PUT — write-only do par (app_id, app_secret). Cifra o secret via envelope
    // encryption (@divulga/crypto) e guarda o blob serializado em appSecretRef.
    // Upsert por conta: substitui o par anterior (uma chave Shopee ativa/conta).
    put: publicProcedure.input(putShopeeKeysInput).mutation(async ({ ctx, input }) => {
      let blob: ReturnType<typeof encrypt>;
      try {
        blob = encrypt(input.appSecret, keyProvider());
      } catch (err) {
        // KMS não configurado → erro de servidor explícito (não vaza o secret).
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "não foi possível cifrar o app_secret (envelope/KMS indisponível): " +
            (err instanceof Error ? err.message : "erro"),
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
          // Estado volta a `sem_acesso` ao gravar — vira `ativa` só após o
          // health-check confirmar (PUT só persiste; a revalidação é o passo 2).
          if (existing) {
            return tx.accountShopeeKey.update({
              where: { id: existing.id },
              data: {
                appId: input.appId,
                appSecretRef,
                state: "sem_acesso",
                healthCheckAt: null,
              },
            });
          }
          return tx.accountShopeeKey.create({
            data: {
              accountId: ctx.accountId,
              appId: input.appId,
              appSecretRef,
              state: "sem_acesso",
            },
          });
        },
        ctx.db,
      );
      return { id: key.id, state: key.state, appId: key.appId };
    }),

    // HEALTH-CHECK — sonda REAL assinada com as chaves DA CONTA, deriva o estado
    // real e dispara o sinal de chaves. (integracao-shopee §Ciclo de vida.)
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

      // (1) DECIFRA o appSecret em memória (nunca persistido/logado).
      const blob = JSON.parse(key.appSecretRef) as EncryptedBlob;
      const appSecret = decrypt(blob, keyProvider()).toString("utf8");

      // (2) SONDA real assinada com as chaves da conta. `null` = transitório
      //     (5xx/rede): NÃO rebaixa — só carimba a verificação, mantém o estado.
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

      // O ShopeeClient memoizado da conta pode ter ficado obsoleto (estado mudou):
      // invalida p/ a próxima conversão refletir o estado novo.
      invalidateShopeeAccount(ctx.accountId);

      // (3) TRANSIÇÃO ativa → não-ativa EM OPERAÇÃO → pausa + notifica
      //     ("reconecte suas chaves"). sem-acesso-desde-sempre é silencioso
      //     (caminho default genérico). (integracao-shopee §Ciclo de vida.)
      if (key.state === "ativa" && newState !== "ativa") {
        await ctx.notif.emit({
          type: "chaves_shopee_falharam",
          entityRef: ctx.accountId,
        });
      }

      return {
        state: updated.state,
        lastVerification: updated.healthCheckAt,
      };
    }),

    // DELETE — descarta o handle cifrado e zera o acesso da conta.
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
