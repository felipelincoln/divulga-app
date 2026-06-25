// PRODUCERS §4 — RELAY outbox → fila (at-least-once, exactly-once efetivo).
//
// Drena `outbox` chamando `Fila.depositar`. A idempotência VIVE NA FILA
// (depositar: tombstone-check + createMany skipDuplicates), então o relay pode
// ser at-least-once sem duplicar.
//
// Ordem de commit (por linha):
//   1. LÊ um lote de não-entregues (claim com FOR UPDATE SKIP LOCKED).
//   2. DEPOSITA primeiro (idempotente; respeita tombstone) — commita na TX da
//      fila ANTES de marcarmos a outbox.
//   3. SÓ DEPOIS marca a outbox `entregue_a_fila = true`.
//
// Crash entre 2 e 3 → na próxima volta a linha ainda está false, re-deposita →
// duplicado/tombstoned (no-op) → marca entregue. At-least-once no relay,
// exactly-once no efeito (graças ao id_pedido determinístico). Tombstone: se o
// pedido foi cancelado, depositar retorna `tombstoned` e NÃO ressuscita; o relay
// ainda marca a linha entregue (trabalho concluído).

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Queue } from "@divulga/queue";
import type { Job } from "@divulga/contracts";

export interface RelayDeps {
  db: PrismaClient;
  queue: Queue;
  now?: () => Date;
}

interface OutboxClaim {
  id: string;
  payload: unknown;
}

/**
 * Drena até `lote` linhas da outbox de UMA conta (sob RLS). Retorna quantas
 * foram entregues à fila nesta volta. Idempotente: re-rodar é seguro.
 */
export async function drainOutbox(
  deps: RelayDeps,
  accountId: string,
  batch = 100,
): Promise<number> {
  // 1. Claim com SKIP LOCKED (permite N workers sem colidir na mesma linha).
  const rows = await withAccount(
    accountId,
    (tx) => tx.$queryRaw<OutboxClaim[]>`
      SELECT id, payload FROM outbox
      WHERE account_id = ${accountId} AND delivered_to_queue = false
      ORDER BY created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${batch}
    `,
    deps.db,
  );

  let delivered = 0;
  for (const row of rows) {
    // 2. DEPOSITA primeiro (idempotente; depositado | duplicado | tombstoned —
    //    todos "entregue com sucesso" do ponto de vista do relay).
    await deps.queue.deposit(row.payload as Job);

    // 3. SÓ DEPOIS marca a outbox entregue.
    await withAccount(
      accountId,
      (tx) =>
        tx.outbox.update({
          where: { id: row.id },
          data: { deliveredToQueue: true },
        }),
      deps.db,
    );
    delivered++;
  }

  return delivered;
}

/**
 * Loop periódico do relay (rede de segurança; uma borda LISTEN/NOTIFY na outbox
 * daria latência baixa). Retorna a função de parada.
 */
export function startRelay(
  deps: RelayDeps,
  opts: {
    intervalMs: number;
    accounts: () => Promise<string[]>;
    batch?: number;
    onError?: (e: unknown) => void;
  },
): () => void {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const accounts = await opts.accounts();
      for (const accountId of accounts) {
        if (stopped) break;
        await drainOutbox(deps, accountId, opts.batch ?? 100);
      }
    } catch (e) {
      opts.onError?.(e);
    }
  };
  const handle = setInterval(() => void tick(), opts.intervalMs);
  return () => {
    stopped = true;
    clearInterval(handle);
  };
}
