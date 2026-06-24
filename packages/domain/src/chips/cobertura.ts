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
import { withConta } from "@divulga/db";

export interface CoberturaDeps {
  db: PrismaClient;
  now?: () => Date;
}

export interface DescobertoRow {
  idPedido: string;
  grupoId: string;
}

interface MarcadoRow {
  id_pedido: string;
  grupo_id: string;
  campanha_id: string;
  produto_canonico_id: string | null;
}

/**
 * Varre pedidos de campanha `elegivel` em grupos sem cobertura, marca
 * `aguardando_cobertura`, e ajusta a contabilidade do link-status para não travar
 * em ⌛. Idempotente: re-rodar não re-marca (o WHERE exige sub_estado='elegivel').
 *
 * Devolve os grupos recém-marcados (1 entrada por pedido) p/ a borda emitir
 * `grupo_descoberto`.
 */
export async function varrerCobertura(
  deps: CoberturaDeps,
  contaId: string,
): Promise<DescobertoRow[]> {
  const agora = (deps.now ?? (() => new Date()))();

  return withConta(
    contaId,
    async (tx) => {
      // (1) marca aguardando_cobertura os pedidos de campanha `elegivel` em grupos
      //     SEM chip preferido (sem cobertura). LEFT JOIN à reserva p/ recuperar
      //     produto+ciclo (imutáveis) e fechar a contabilidade do link-status.
      const marcados = await tx.$queryRaw<MarcadoRow[]>`
        UPDATE pedido p
        SET sub_estado = 'aguardando_cobertura', atualizado_em = ${agora}
        FROM reserva_cooldown rc
        WHERE p.conta_id = ${contaId}
          AND p.estado = 'pendente'
          AND p.sub_estado = 'elegivel'
          AND p.origem = 'campanha'
          AND rc.conta_id = p.conta_id
          AND rc.id_pedido = p.id_pedido
          AND NOT EXISTS (
            SELECT 1 FROM atribuicao_grupo a
            WHERE a.grupo_id = p.grupo_id
              AND a.chip_preferido_id IS NOT NULL
          )
        RETURNING p.id_pedido, p.grupo_id, p.batch_id AS campanha_id,
                  rc.produto_canonico_id, rc.ciclo_cooldown
      `;

      // (2) por pedido marcado: decrementa grupos_esperados do link-status do
      //     mesmo (campanha×produto×ciclo) e re-checa o fechamento. Se ao
      //     decrementar terminais === esperados, fecha agora (sem o pedido órfão).
      for (const m of marcados) {
        if (!m.produto_canonico_id) continue;
        // O ciclo viaja no RETURNING como bigint do Postgres → Prisma o devolve
        // como bigint; reusamos via subquery por id_pedido p/ não depender do tipo
        // serializado. Decrementa só enquanto a linha está em_andamento.
        await tx.$executeRaw`
          WITH alvo AS (
            SELECT cls.id
            FROM campanha_link_status cls
            JOIN reserva_cooldown rc
              ON rc.conta_id = cls.conta_id
             AND rc.produto_canonico_id = cls.produto_canonico_id
             AND rc.ciclo_cooldown = cls.ciclo_cooldown
            WHERE cls.campanha_id = ${m.campanha_id}
              AND rc.id_pedido = ${m.id_pedido}
              AND cls.status = 'em_andamento'
            LIMIT 1
          )
          UPDATE campanha_link_status cls
          SET grupos_esperados = GREATEST(cls.grupos_esperados - 1, cls.grupos_terminais),
              atualizado_em = ${agora}
          FROM alvo
          WHERE cls.id = alvo.id
        `;
        // RE-CHECA fechamento: se terminais alcançou esperados após o decremento,
        // fecha monotônico (CAS em ampulheta). entregues===esperados→✅,
        // entregues===0→❌, senão ⚠️.
        await tx.$executeRaw`
          UPDATE campanha_link_status cls
          SET status = (CASE WHEN cls.grupos_entregues >= cls.grupos_esperados THEN 'concluido'
                             WHEN cls.grupos_entregues = 0                      THEN 'nao_disparou'
                             ELSE 'parcial' END)::"LinkStatus",
              reacao_aplicada = (CASE WHEN cls.grupos_entregues >= cls.grupos_esperados THEN 'check'
                                      WHEN cls.grupos_entregues = 0                      THEN 'x'
                                      ELSE 'warn' END)::"ReacaoAplicada",
              atualizado_em = ${agora}
          FROM reserva_cooldown rc
          WHERE rc.id_pedido = ${m.id_pedido}
            AND cls.campanha_id = ${m.campanha_id}
            AND cls.produto_canonico_id = rc.produto_canonico_id
            AND cls.ciclo_cooldown = rc.ciclo_cooldown
            AND cls.status = 'em_andamento'
            AND cls.reacao_aplicada = 'ampulheta'
            AND cls.grupos_terminais >= cls.grupos_esperados
        `;
      }

      return marcados.map((m) => ({ idPedido: m.id_pedido, grupoId: m.grupo_id }));
    },
    deps.db,
  );
}
