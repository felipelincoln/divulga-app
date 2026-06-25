// VARREDOR DE COBERTURA — quem MARCA `aguardando_cobertura`. campanha.md / ingestao.md.
//
// O modelo de consumo é PULL: o chip chama `fila.reservarProximo({ raias })` e só
// puxa pedidos das raias que detém. Um pedido de CAMPANHA num grupo sem chip
// curado nasce `elegivel` e NINGUÉM o puxa — ficaria `elegivel` para sempre. Sem
// este varredor o `sub_estado='aguardando_cobertura'` é estado MORTO e:
//   - o gate de `emitir('grupo_descoberto')` (consulta aguardando_cobertura) nunca
//     passa → a notificação nunca dispara;
//   - o link-status travaria em ⌛ eterno (o terminal nunca vem p/ esse grupo).
//
// Este tick (irmão do Reaper, mesmo loop por-relógio) detecta o pedido de campanha
// `elegivel` num grupo SEM cobertura (sem atribuicao_grupo com chip preferido) e:
//   1. marca `aguardando_cobertura` (destrava o gate de grupo_descoberto);
//   2. DECREMENTA `grupos_esperados` da linha campanha_link_status correspondente
//      e RE-CHECA o CAS de fechamento — assim o link fecha ⚠️/❌ sem esperar o
//      impossível (nada se perde calado: o grupo aparece como descoberto na UI via
//      a notificação, não como ⌛ eterno). Quando a cobertura voltar, o pedido
//      re-entra como NOVO ciclo (re-reserva pelo pipeline).
//
// Devolve os grupos recém-descobertos p/ a borda emitir `grupo_descoberto` (o
// próprio emitir() reconfere o gate — agora true porque acabamos de marcar).

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";

export interface CoverageDeps {
  db: PrismaClient;
  now?: () => Date;
}

export interface DiscoveredRow {
  jobId: string;
  groupId: string;
}

interface MarkedRow {
  job_id: string;
  group_id: string;
  campaign_id: string;
  canonical_product_id: string | null;
}

/**
 * Varre pedidos de campanha `elegivel` em grupos sem cobertura, marca
 * `aguardando_cobertura`, e ajusta a contabilidade do link-status para não travar
 * em ⌛. Idempotente: re-rodar não re-marca (o WHERE exige sub_estado='elegivel').
 *
 * Devolve os grupos recém-marcados (1 entrada por pedido) p/ a borda emitir
 * `grupo_descoberto`.
 */
export async function sweepCoverage(
  deps: CoverageDeps,
  accountId: string,
): Promise<DiscoveredRow[]> {
  const now = (deps.now ?? (() => new Date()))();

  return withAccount(
    accountId,
    async (tx) => {
      // (1) marca aguardando_cobertura os pedidos de campanha `elegivel` em grupos
      //     SEM chip preferido (sem cobertura). LEFT JOIN à reserva p/ recuperar
      //     produto+ciclo (imutáveis) e fechar a contabilidade do link-status.
      const marked = await tx.$queryRaw<MarkedRow[]>`
        UPDATE job p
        SET sub_state = 'awaiting_coverage', updated_at = ${now}
        FROM reservation_cooldown rc
        WHERE p.account_id = ${accountId}
          AND p.state = 'pending'
          AND p.sub_state = 'eligible'
          AND p.source = 'campaign'
          AND rc.account_id = p.account_id
          AND rc.job_id = p.job_id
          AND NOT EXISTS (
            SELECT 1 FROM group_assignment a
            WHERE a.group_id = p.group_id
              AND a.preferred_chip_id IS NOT NULL
          )
        RETURNING p.job_id, p.group_id, p.batch_id AS campaign_id,
                  rc.canonical_product_id, rc.cooldown_cycle
      `;

      // (2) por pedido marcado: decrementa grupos_esperados do link-status do
      //     mesmo (campanha×produto×ciclo) e re-checa o fechamento. Se ao
      //     decrementar terminais === esperados, fecha agora (sem o pedido órfão).
      for (const m of marked) {
        if (!m.canonical_product_id) continue;
        // O ciclo viaja no RETURNING como bigint do Postgres → Prisma o devolve
        // como bigint; reusamos via subquery por id_pedido p/ não depender do tipo
        // serializado. Decrementa só enquanto a linha está em_andamento.
        await tx.$executeRaw`
          WITH alvo AS (
            SELECT cls.id
            FROM campaign_link_status cls
            JOIN reservation_cooldown rc
              ON rc.account_id = cls.account_id
             AND rc.canonical_product_id = cls.canonical_product_id
             AND rc.cooldown_cycle = cls.cooldown_cycle
            WHERE cls.campaign_id = ${m.campaign_id}
              AND rc.job_id = ${m.job_id}
              AND cls.status = 'in_progress'
            LIMIT 1
          )
          UPDATE campaign_link_status cls
          SET expected_groups = GREATEST(cls.expected_groups - 1, cls.terminal_groups),
              updated_at = ${now}
          FROM alvo
          WHERE cls.id = alvo.id
        `;
        // RE-CHECA fechamento: se terminais alcançou esperados após o decremento,
        // fecha monotônico (CAS em ampulheta). entregues===esperados→✅,
        // entregues===0→❌, senão ⚠️.
        await tx.$executeRaw`
          UPDATE campaign_link_status cls
          SET status = (CASE WHEN cls.delivered_groups >= cls.expected_groups THEN 'completed'
                             WHEN cls.delivered_groups = 0                      THEN 'not_blasted'
                             ELSE 'partial' END)::"LinkStatus",
              applied_reaction = (CASE WHEN cls.delivered_groups >= cls.expected_groups THEN 'check'
                                      WHEN cls.delivered_groups = 0                      THEN 'x'
                                      ELSE 'warn' END)::"ReactionApplied",
              updated_at = ${now}
          FROM reservation_cooldown rc
          WHERE rc.job_id = ${m.job_id}
            AND cls.campaign_id = ${m.campaign_id}
            AND cls.canonical_product_id = rc.canonical_product_id
            AND cls.cooldown_cycle = rc.cooldown_cycle
            AND cls.status = 'in_progress'
            AND cls.applied_reaction = 'hourglass'
            AND cls.terminal_groups >= cls.expected_groups
        `;
      }

      return marked.map((m) => ({ jobId: m.job_id, groupId: m.group_id }));
    },
    deps.db,
  );
}
