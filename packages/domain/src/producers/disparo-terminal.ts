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

import { withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

export interface DisparoTerminalDeps {
  db: PrismaClient;
  now?: () => Date;
}

/** Status agregado do disparo (espelha enum DisparoStatus). */
export type DisparoStatusAgregado = "concluido" | "parcial" | "falhou";

interface AgregadoLinha {
  total: bigint;
  pendentes: bigint;
  entregues: bigint;
}

/**
 * Decide o status agregado a partir das contagens. PURA (testável sem DB).
 * `null` = ainda em andamento (há pendentes → não fecha; quórum incompleto).
 */
export function decidirStatusDisparo(c: {
  total: number;
  pendentes: number;
  entregues: number;
}): DisparoStatusAgregado | null {
  if (c.total === 0) return null; // sem pedidos: nada a fechar.
  if (c.pendentes > 0) return null; // quórum incompleto → continua `enviando`.
  if (c.entregues === 0) return "falhou"; // nenhum recebeu.
  if (c.entregues === c.total) return "concluido"; // todos entregues.
  return "parcial"; // alguns sim, outros não.
}

/**
 * Contabiliza um terminal de disparo rápido: recomputa o agregado dos pedidos do
 * batch e FECHA `statusAgregado` (monotônico) quando o quórum está completo.
 * Idempotente: enquanto há pendentes não fecha; CAS em `enviando` garante que
 * apenas UM terminal — o último — efetiva a transição. Devolve o status fixado
 * agora (p/ a borda publicar) ou `null` se ainda em andamento / já fechado.
 */
export async function contabilizarTerminalDisparo(
  deps: DisparoTerminalDeps,
  args: { contaId: string; disparoId: string },
): Promise<DisparoStatusAgregado | null> {
  const agora = (deps.now ?? (() => new Date()))();

  return withConta(
    args.contaId,
    async (tx) => {
      // Contagem VIVA dos pedidos do batch (batch_id = disparo_id).
      const [linha] = await tx.$queryRaw<AgregadoLinha[]>`
        SELECT
          COUNT(*)                                            AS total,
          COUNT(*) FILTER (WHERE estado = 'pendente')         AS pendentes,
          COUNT(*) FILTER (WHERE estado = 'entregue')         AS entregues
        FROM pedido
        WHERE conta_id = ${args.contaId} AND batch_id = ${args.disparoId}
      `;
      if (!linha) return null;

      const status = decidirStatusDisparo({
        total: Number(linha.total),
        pendentes: Number(linha.pendentes),
        entregues: Number(linha.entregues),
      });
      if (!status) return null; // ainda em andamento.

      // CAS monotônico: só sai de `enviando` UMA vez.
      const upd = await tx.$executeRaw`
        UPDATE disparo
        SET status_agregado = ${status}::"DisparoStatus",
            atualizado_em = ${agora}
        WHERE disparo_id = ${args.disparoId}
          AND status_agregado = 'enviando'
      `;
      return upd > 0 ? status : null; // 0 = já fechado (idempotente).
    },
    deps.db,
  );
}
