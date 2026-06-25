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

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

import type { FinalReaction } from "./link-status.js";

export interface CampaignTerminalDeps {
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
export async function resolveTerminalReservation(
  deps: CampaignTerminalDeps,
  args: { accountId: string; jobId: string; delivered: boolean },
): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  const newItem = args.delivered ? "definitiva" : "liberada";
  await withAccount(
    args.accountId,
    (tx) => tx.$executeRaw`
      UPDATE reserva_cooldown
      SET estado = ${newItem}::"ReservaCooldownEstado",
          atualizado_em = ${now}
      WHERE conta_id = ${args.accountId}
        AND id_pedido = ${args.jobId}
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
export async function countCampaignTerminal(
  deps: CampaignTerminalDeps,
  args: {
    accountId: string;
    campaignId: string;
    canonicalProductId: string;
    cycle: bigint;
    delivered: boolean;
  },
): Promise<{ closed: FinalReaction | null }> {
  const now = (deps.now ?? (() => new Date()))();
  return withAccount(
    args.accountId,
    async (tx) => {
      // (1) incremento atômico — só enquanto a linha está aberta (em_andamento).
      const incr = await tx.$queryRaw<
        { id: string; expected_groups: number; terminal_groups: number; delivered_groups: number }[]
      >`
        UPDATE campanha_link_status
        SET grupos_terminais = grupos_terminais + 1,
            grupos_entregues = grupos_entregues + (CASE WHEN ${args.delivered} THEN 1 ELSE 0 END),
            atualizado_em = ${now}
        WHERE campanha_id = ${args.campaignId}
          AND produto_canonico_id = ${args.canonicalProductId}
          AND ciclo_cooldown = ${args.cycle}
          AND status = 'em_andamento'
        RETURNING id, grupos_esperados, grupos_terminais, grupos_entregues
      `;
      const row = incr[0];
      if (!row) return { closed: null }; // linha inexistente / já fechada.

      // Ainda faltam terminais → segue ⌛.
      if (row.terminal_groups < row.expected_groups) return { closed: null };

      // (2) último terminal: fecha monotônico (CAS em ampulheta).
      const reaction: FinalReaction =
        row.delivered_groups >= row.expected_groups
          ? "check"
          : row.delivered_groups === 0
            ? "x"
            : "warn";
      const status =
        reaction === "check" ? "concluido" : reaction === "x" ? "nao_disparou" : "parcial";
      const reason =
        reaction === "check"
          ? null
          : reaction === "x"
            ? "nenhum grupo entregou"
            : "parte dos grupos entregou";

      const closed = await tx.$executeRaw`
        UPDATE campanha_link_status
        SET status = ${status}::"LinkStatus",
            reacao_aplicada = ${reaction}::"ReacaoAplicada",
            motivo = ${reason},
            atualizado_em = ${now}
        WHERE id = ${row.id}
          AND reacao_aplicada = 'ampulheta'
      `;
      return { closed: closed > 0 ? reaction : null };
    },
    deps.db,
  );
}
