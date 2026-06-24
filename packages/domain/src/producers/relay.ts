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

import { withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import type { Fila } from "@divulga/queue";
import type { Pedido } from "@divulga/contracts";

export interface RelayDeps {
  db: PrismaClient;
  fila: Fila;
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
export async function drenarOutbox(
  deps: RelayDeps,
  contaId: string,
  lote = 100,
): Promise<number> {
  // 1. Claim com SKIP LOCKED (permite N workers sem colidir na mesma linha).
  const linhas = await withConta(
    contaId,
    (tx) => tx.$queryRaw<OutboxClaim[]>`
      SELECT id, payload FROM outbox
      WHERE conta_id = ${contaId} AND entregue_a_fila = false
      ORDER BY criado_em ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${lote}
    `,
    deps.db,
  );

  let entregues = 0;
  for (const linha of linhas) {
    // 2. DEPOSITA primeiro (idempotente; depositado | duplicado | tombstoned —
    //    todos "entregue com sucesso" do ponto de vista do relay).
    await deps.fila.depositar(linha.payload as Pedido);

    // 3. SÓ DEPOIS marca a outbox entregue.
    await withConta(
      contaId,
      (tx) =>
        tx.outbox.update({
          where: { id: linha.id },
          data: { entregueAFila: true },
        }),
      deps.db,
    );
    entregues++;
  }

  return entregues;
}

/**
 * Loop periódico do relay (rede de segurança; uma borda LISTEN/NOTIFY na outbox
 * daria latência baixa). Retorna a função de parada.
 */
export function iniciarRelay(
  deps: RelayDeps,
  opts: {
    intervaloMs: number;
    contas: () => Promise<string[]>;
    lote?: number;
    onErro?: (e: unknown) => void;
  },
): () => void {
  let parado = false;
  const tick = async () => {
    if (parado) return;
    try {
      const contas = await opts.contas();
      for (const contaId of contas) {
        if (parado) break;
        await drenarOutbox(deps, contaId, opts.lote ?? 100);
      }
    } catch (e) {
      opts.onErro?.(e);
    }
  };
  const handle = setInterval(() => void tick(), opts.intervaloMs);
  return () => {
    parado = true;
    clearInterval(handle);
  };
}
