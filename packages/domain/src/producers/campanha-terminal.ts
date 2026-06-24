// PRODUCERS — FECHAMENTO TERMINAL da CAMPANHA (agregação + ciclo da reserva).
//
// Lógica PURA/testável que o handler de runtime (apps/workers iniciarFeedbackCampanha)
// invoca a cada FeedbackTerminal de origem=campanha. Duas transições idempotentes,
// ambas CAS sem corrida (UPDATE atômico no Postgres):
//
//   §1 contabilizarTerminalCampanha — incrementa terminais (+entregues) na linha
//      campanha_link_status e FECHA monotônico (✅/⚠️/❌) quando todos terminam.
//   §2 resolverReservaTerminal      — reserva_cooldown tentativa → definitiva
//      (entregue, segura o ciclo) | liberada (não-entregue, re-tentável no ciclo).
//
// SEM CORRIDA: N terminais concorrentes (vários chips) incrementam a MESMA linha;
// o `+1` é atômico e o fechamento só dispara quando terminais === esperados, com
// guarda `reacao_aplicada='ampulheta'` (CAS) garantindo que EXATAMENTE um terminal
// — o último — faz a transição. Replay do mesmo id_pedido é no-op (o terminal só
// é emitido uma vez por pedido; tombstone na fila).

import { withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

import type { ReacaoFinal } from "./link-status.js";

export interface CampanhaTerminalDeps {
  db: PrismaClient;
  now?: () => Date;
}

/**
 * §2 — resolve o ciclo da reserva de cooldown no terminal, casando por id_pedido.
 *
 *  - entregue       → `definitiva`: o cooldown segura o ciclo (não re-dispara o
 *    produto naquele grupo até o próximo ciclo).
 *  - não-entregue   → `liberada`: libera p/ re-tentar no MESMO ciclo (o pipeline
 *    re-reserva via ON CONFLICT DO UPDATE quando estado='liberada').
 *
 * CAS `estado='tentativa'`: idempotente — replay/terminal duplicado não regride
 * uma definitiva/liberada.
 */
export async function resolverReservaTerminal(
  deps: CampanhaTerminalDeps,
  args: { contaId: string; idPedido: string; entregue: boolean },
): Promise<void> {
  const agora = (deps.now ?? (() => new Date()))();
  const novo = args.entregue ? "definitiva" : "liberada";
  await withConta(
    args.contaId,
    (tx) => tx.$executeRaw`
      UPDATE reserva_cooldown
      SET estado = ${novo}::"ReservaCooldownEstado",
          atualizado_em = ${agora}
      WHERE conta_id = ${args.contaId}
        AND id_pedido = ${args.idPedido}
        AND estado = 'tentativa'
    `,
    deps.db,
  );
}

/**
 * §1 — contabiliza UM terminal na linha campanha_link_status e fecha quando todos
 * terminam. Devolve `{ fechou }` = a reação final aplicada AGORA (p/ a borda
 * reagir no WhatsApp) ou `null` se ainda há terminais pendentes / já fechou.
 *
 * Ordem (1 TX):
 *  (1) incremento atômico +1 terminal (+1 entregue se aplicável) enquanto a linha
 *      está `em_andamento`. Devolve esperados/terminais/entregues + id.
 *  (2) se terminais === esperados → fecha monotônico com CAS em ampulheta:
 *        entregues === esperados → ✅ concluido
 *        entregues === 0         → ❌ nao_disparou
 *        senão                   → ⚠️ parcial
 */
export async function contabilizarTerminalCampanha(
  deps: CampanhaTerminalDeps,
  args: {
    contaId: string;
    campanhaId: string;
    produtoCanonicoId: string;
    ciclo: bigint;
    entregue: boolean;
  },
): Promise<{ fechou: ReacaoFinal | null }> {
  const agora = (deps.now ?? (() => new Date()))();
  return withConta(
    args.contaId,
    async (tx) => {
      // (1) incremento atômico — só enquanto a linha está aberta (em_andamento).
      const incr = await tx.$queryRaw<
        { id: string; grupos_esperados: number; grupos_terminais: number; grupos_entregues: number }[]
      >`
        UPDATE campanha_link_status
        SET grupos_terminais = grupos_terminais + 1,
            grupos_entregues = grupos_entregues + (CASE WHEN ${args.entregue} THEN 1 ELSE 0 END),
            atualizado_em = ${agora}
        WHERE campanha_id = ${args.campanhaId}
          AND produto_canonico_id = ${args.produtoCanonicoId}
          AND ciclo_cooldown = ${args.ciclo}
          AND status = 'em_andamento'
        RETURNING id, grupos_esperados, grupos_terminais, grupos_entregues
      `;
      const row = incr[0];
      if (!row) return { fechou: null }; // linha inexistente / já fechada.

      // Ainda faltam terminais → segue ⌛.
      if (row.grupos_terminais < row.grupos_esperados) return { fechou: null };

      // (2) último terminal: fecha monotônico (CAS em ampulheta).
      const reacao: ReacaoFinal =
        row.grupos_entregues >= row.grupos_esperados
          ? "check"
          : row.grupos_entregues === 0
            ? "x"
            : "warn";
      const status =
        reacao === "check" ? "concluido" : reacao === "x" ? "nao_disparou" : "parcial";
      const motivo =
        reacao === "check"
          ? null
          : reacao === "x"
            ? "nenhum grupo entregou"
            : "parte dos grupos entregou";

      const fechou = await tx.$executeRaw`
        UPDATE campanha_link_status
        SET status = ${status}::"LinkStatus",
            reacao_aplicada = ${reacao}::"ReacaoAplicada",
            motivo = ${motivo},
            atualizado_em = ${agora}
        WHERE id = ${row.id}
          AND reacao_aplicada = 'ampulheta'
      `;
      return { fechou: fechou > 0 ? reacao : null };
    },
    deps.db,
  );
}
