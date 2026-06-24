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

import { withConta } from "@divulga/db";
import { decrypt, encrypt, keyProviderFromEnv } from "@divulga/crypto";
import type { EncryptedBlob, KeyProvider } from "@divulga/crypto";
import { sondarChavesConta, transporteFetch } from "@divulga/shopee";
import { invalidarShopeeConta } from "@divulga/workers";

import { router, publicProcedure } from "../trpc.js";

// ── Schemas ──────────────────────────────────────────────────────────────────

const janelaInput = z
  .object({
    inicio: z.string().regex(/^\d{2}:\d{2}$/, "HH:MM"),
    fim: z.string().regex(/^\d{2}:\d{2}$/, "HH:MM"),
  })
  .optional();

const editarConfigInput = z.object({
  fusoHorario: z.string().min(1).optional(),
  cooldownDuracaoSeg: z.number().int().nonnegative().optional(),
  janelaAtivaPadrao: janelaInput,
});

const putChavesShopeeInput = z.object({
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
function janelaParaContrato(
  raw: unknown,
): { inicio: string; fim: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const j = raw as Record<string, unknown>;
  const horaIni = typeof j.hora_ini === "number" ? j.hora_ini : undefined;
  const horaFim = typeof j.hora_fim === "number" ? j.hora_fim : undefined;
  if (horaIni === undefined || horaFim === undefined) return undefined;
  const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return { inicio: hh(horaIni), fim: hh(horaFim) };
}

/** "HH:MM" → hora inteira (jsonb da Conta guarda hora_ini/hora_fim em horas). */
function horaDe(hhmm: string): number {
  return Number(hhmm.slice(0, 2));
}

// ─────────────────────────────────────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────────────────────────────────────

export const configRouter = router({
  // ── GET CONFIG DA CONTA ──────────────────────────────────────────────────────
  get: publicProcedure.query(async ({ ctx }) => {
    const conta = await withConta(
      ctx.contaId,
      (tx) => tx.conta.findUnique({ where: { id: ctx.contaId } }),
      ctx.db,
    );
    if (!conta) throw new TRPCError({ code: "NOT_FOUND", message: "conta não encontrada" });
    return {
      fusoHorario: conta.fuso,
      cooldownDuracaoSeg: Math.round(conta.cooldownDuracaoMs / 1000),
      janelaAtivaPadrao: janelaParaContrato(conta.janelaAtivaChips),
      // redirector_dominio não é modelado na Conta hoje (vem da camada redirect);
      // mantemos o campo no contrato como null até a frente SHOPEE/redirect modelar.
      redirectorDominio: null as string | null,
    };
  }),

  // ── PATCH CONFIG (fuso reseta limites diários; cooldown em seg) ──────────────
  update: publicProcedure.input(editarConfigInput).mutation(async ({ ctx, input }) => {
    const conta = await withConta(
      ctx.contaId,
      (tx) =>
        tx.conta.update({
          where: { id: ctx.contaId },
          data: {
            ...(input.fusoHorario !== undefined && { fuso: input.fusoHorario }),
            ...(input.cooldownDuracaoSeg !== undefined && {
              cooldownDuracaoMs: input.cooldownDuracaoSeg * 1000,
            }),
            ...(input.janelaAtivaPadrao !== undefined && {
              janelaAtivaChips: {
                hora_ini: horaDe(input.janelaAtivaPadrao.inicio),
                hora_fim: horaDe(input.janelaAtivaPadrao.fim),
              } as never,
            }),
          },
        }),
      ctx.db,
    );
    return {
      fusoHorario: conta.fuso,
      cooldownDuracaoSeg: Math.round(conta.cooldownDuracaoMs / 1000),
      janelaAtivaPadrao: janelaParaContrato(conta.janelaAtivaChips),
      redirectorDominio: null as string | null,
    };
  }),

  // ── CHAVES SHOPEE (ciclo de vida — integracao-shopee) ───────────────────────
  shopee: router({
    // GET — status só; NUNCA devolve app_secret nem o handle cifrado.
    get: publicProcedure.query(async ({ ctx }) => {
      const chave = await withConta(
        ctx.contaId,
        (tx) =>
          tx.chaveShopeeConta.findFirst({
            where: { contaId: ctx.contaId },
            orderBy: { criadoEm: "desc" },
          }),
        ctx.db,
      );
      if (!chave) {
        return {
          estado: "sem_acesso" as const,
          appId: null as string | null,
          ultimaVerificacao: null as Date | null,
        };
      }
      return {
        estado: chave.estado,
        // app_id NÃO é segredo (identificador público do app); o secret nunca sai.
        appId: chave.appId,
        ultimaVerificacao: chave.healthCheckEm,
      };
    }),

    // PUT — write-only do par (app_id, app_secret). Cifra o secret via envelope
    // encryption (@divulga/crypto) e guarda o blob serializado em appSecretRef.
    // Upsert por conta: substitui o par anterior (uma chave Shopee ativa/conta).
    put: publicProcedure.input(putChavesShopeeInput).mutation(async ({ ctx, input }) => {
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

      const chave = await withConta(
        ctx.contaId,
        async (tx) => {
          const existente = await tx.chaveShopeeConta.findFirst({
            where: { contaId: ctx.contaId },
            orderBy: { criadoEm: "desc" },
          });
          // Estado volta a `sem_acesso` ao gravar — vira `ativa` só após o
          // health-check confirmar (PUT só persiste; a revalidação é o passo 2).
          if (existente) {
            return tx.chaveShopeeConta.update({
              where: { id: existente.id },
              data: {
                appId: input.appId,
                appSecretRef,
                estado: "sem_acesso",
                healthCheckEm: null,
              },
            });
          }
          return tx.chaveShopeeConta.create({
            data: {
              contaId: ctx.contaId,
              appId: input.appId,
              appSecretRef,
              estado: "sem_acesso",
            },
          });
        },
        ctx.db,
      );
      return { id: chave.id, estado: chave.estado, appId: chave.appId };
    }),

    // HEALTH-CHECK — sonda REAL assinada com as chaves DA CONTA, deriva o estado
    // real e dispara o sinal de chaves. (integracao-shopee §Ciclo de vida.)
    healthCheck: publicProcedure.mutation(async ({ ctx }) => {
      const chave = await withConta(
        ctx.contaId,
        (tx) =>
          tx.chaveShopeeConta.findFirst({
            where: { contaId: ctx.contaId },
            orderBy: { criadoEm: "desc" },
          }),
        ctx.db,
      );
      if (!chave) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "nenhuma chave Shopee configurada nesta conta",
        });
      }

      // (1) DECIFRA o appSecret em memória (nunca persistido/logado).
      const blob = JSON.parse(chave.appSecretRef) as EncryptedBlob;
      const appSecret = decrypt(blob, keyProvider()).toString("utf8");

      // (2) SONDA real assinada com as chaves da conta. `null` = transitório
      //     (5xx/rede): NÃO rebaixa — só carimba a verificação, mantém o estado.
      const estadoReal = await sondarChavesConta(
        { appId: chave.appId, appSecret },
        transporteFetch(),
      );
      const novoEstado = estadoReal ?? chave.estado;

      const agora = new Date();
      const atualizada = await withConta(
        ctx.contaId,
        (tx) =>
          tx.chaveShopeeConta.update({
            where: { id: chave.id },
            data: { estado: novoEstado, healthCheckEm: agora },
          }),
        ctx.db,
      );

      // O ShopeeClient memoizado da conta pode ter ficado obsoleto (estado mudou):
      // invalida p/ a próxima conversão refletir o estado novo.
      invalidarShopeeConta(ctx.contaId);

      // (3) TRANSIÇÃO ativa → não-ativa EM OPERAÇÃO → pausa + notifica
      //     ("reconecte suas chaves"). sem-acesso-desde-sempre é silencioso
      //     (caminho default genérico). (integracao-shopee §Ciclo de vida.)
      if (chave.estado === "ativa" && novoEstado !== "ativa") {
        await ctx.notif.emitir({
          tipo: "chaves_shopee_falharam",
          entidadeRef: ctx.contaId,
        });
      }

      return {
        estado: atualizada.estado,
        ultimaVerificacao: atualizada.healthCheckEm,
      };
    }),

    // DELETE — descarta o handle cifrado e zera o acesso da conta.
    remove: publicProcedure.mutation(async ({ ctx }) => {
      await withConta(
        ctx.contaId,
        (tx) => tx.chaveShopeeConta.deleteMany({ where: { contaId: ctx.contaId } }),
        ctx.db,
      );
      return { removido: true };
    }),
  }),
});
