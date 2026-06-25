// SALDO DIÁRIO — fonte ÚNICA do limite, débito atômico com o despacho.
//
// Helpers de borda: o "dia no fuso da conta" (chave do saldo_diario) e o
// upsert/garantia da linha do dia com o limite efetivo do chip. O DÉBITO em si
// vive em DespachoStore.despacharNaTx (atômico com a reserva); aqui só o setup.

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import type { ChipId } from "@divulga/queue";

/**
 * Dia (00:00 UTC) correspondente a `now` no fuso `tz`. saldo_diario.dia é DATE no
 * fuso da conta; aqui normalizamos via Intl p/ a data-civil naquele fuso e a
 * devolvemos como Date à meia-noite UTC (que o Postgres grava como ::date).
 */
export function dayInTz(now: Date, tz: string): Date {
  // en-CA dá YYYY-MM-DD; estável e parseável.
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return new Date(`${ymd}T00:00:00.000Z`);
}

export interface EnsureBalanceDeps {
  db: PrismaClient;
}

/**
 * Garante a linha saldo_diario do dia com o limite efetivo. Idempotente: se já
 * existe, NÃO mexe no consumido (só pode atualizar o limite efetivo via rampa).
 */
export async function ensureDayBalance(
  deps: EnsureBalanceDeps,
  accountId: string,
  chipId: ChipId,
  day: Date,
  effectiveLimit: number,
): Promise<void> {
  await withAccount(
    accountId,
    (tx) =>
      tx.dailyBalance.upsert({
        where: { chipId_day: { chipId, day } },
        update: { effectiveLimit },
        create: { chipId, day, accountId, consumed: 0, effectiveLimit },
      }),
    deps.db,
  );
}

/** Saldo restante do dia (limite - consumido); >0 significa que ainda pode enviar. */
export async function remainingBalance(
  deps: EnsureBalanceDeps,
  accountId: string,
  chipId: ChipId,
  day: Date,
): Promise<number> {
  return withAccount(
    accountId,
    async (tx) => {
      const s = await tx.dailyBalance.findUnique({
        where: { chipId_day: { chipId, day } },
        select: { consumed: true, effectiveLimit: true },
      });
      if (!s) return 0;
      return s.effectiveLimit - s.consumed;
    },
    deps.db,
  );
}
