// PRODUCERS — FECHAMENTO TERMINAL do DISPARO RÁPIDO (agregação por batch_id).
//
// Lógica PURA/testável que o handler de runtime (apps/workers iniciarFeedbackDisparo)
// invoca a cada FeedbackTerminal de origem=disparo_rapido. Irmão de
// `contabilizarTerminalCampanha`: o disparo NÃO tem cooldown/reação no grupo de
// entrada (status mora na web — disparo-rapido.md §Status), então o fechamento é
// só a agregação do `disparo.statusAgregado` (enviando → concluido/parcial/falhou).
//
// QUÓRUM honesto: o lote só fecha quando TODOS os pedidos do batch atingem
// terminal (estado != pendente). Um grupo descoberto (pendente indefinido)
// mantém `enviando` até cobertura ou cancelamento — não fura o quórum (igual à
// campanha). A regra de agregação espelha disparo-rapido.md:
//   ✅ concluido — todos entregues · ⚠️ parcial — alguns sim, outros não ·
//   ❌ falhou — nenhum recebeu.
//
// SEM CORRIDA / IDEMPOTENTE: N terminais concorrentes recomputam o agregado a
// partir do estado VIVO dos pedidos (fonte da verdade), e o UPDATE só sai de
// `enviando` UMA vez (guarda CAS `status_agregado='enviando'`). Replay do mesmo
// terminal é no-op (já fechado → 0 linhas).

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

export interface BlastTerminalDeps {
  db: PrismaClient;
  now?: () => Date;
}

/** Status agregado do disparo (espelha enum DisparoStatus). */
export type BlastAggregateStatus = "concluido" | "parcial" | "falhou";

interface AggregateRow {
  total: bigint;
  pending: bigint;
  delivered: bigint;
}

/**
 * Decide o status agregado a partir das contagens. PURA (testável sem DB).
 * `null` = ainda em andamento (há pendentes → não fecha; quórum incompleto).
 */
export function decideBlastStatus(c: {
  total: number;
  pending: number;
  delivered: number;
}): BlastAggregateStatus | null {
  if (c.total === 0) return null; // sem pedidos: nada a fechar.
  if (c.pending > 0) return null; // quórum incompleto → continua `enviando`.
  if (c.delivered === 0) return "falhou"; // nenhum recebeu.
  if (c.delivered === c.total) return "concluido"; // todos entregues.
  return "parcial"; // alguns sim, outros não.
}

/**
 * Contabiliza um terminal de disparo rápido: recomputa o agregado dos pedidos do
 * batch e FECHA `statusAgregado` (monotônico) quando o quórum está completo.
 * Idempotente: enquanto há pendentes não fecha; CAS em `enviando` garante que
 * apenas UM terminal — o último — efetiva a transição. Devolve o status fixado
 * agora (p/ a borda publicar) ou `null` se ainda em andamento / já fechado.
 */
export async function countBlastTerminal(
  deps: BlastTerminalDeps,
  args: { accountId: string; blastId: string },
): Promise<BlastAggregateStatus | null> {
  const now = (deps.now ?? (() => new Date()))();

  return withAccount(
    args.accountId,
    async (tx) => {
      // Contagem VIVA dos pedidos do batch (batch_id = disparo_id).
      const [row] = await tx.$queryRaw<AggregateRow[]>`
        SELECT
          COUNT(*)                                            AS total,
          COUNT(*) FILTER (WHERE estado = 'pendente')         AS pendentes,
          COUNT(*) FILTER (WHERE estado = 'entregue')         AS entregues
        FROM pedido
        WHERE conta_id = ${args.accountId} AND batch_id = ${args.blastId}
      `;
      if (!row) return null;

      const status = decideBlastStatus({
        total: Number(row.total),
        pending: Number(row.pending),
        delivered: Number(row.delivered),
      });
      if (!status) return null; // ainda em andamento.

      // CAS monotônico: só sai de `enviando` UMA vez.
      const upd = await tx.$executeRaw`
        UPDATE disparo
        SET status_agregado = ${status}::"DisparoStatus",
            atualizado_em = ${now}
        WHERE disparo_id = ${args.blastId}
          AND status_agregado = 'enviando'
      `;
      return upd > 0 ? status : null; // 0 = já fechado (idempotente).
    },
    deps.db,
  );
}
