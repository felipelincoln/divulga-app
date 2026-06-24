// REAPER — worker singleton por conta. DESIGN §5.
//
// Fecha número morto (lease de pedido expirado, consumidor caiu sem ack/nack)
// RAMIFICANDO por DESPACHO — porque pedido DESPACHADO não pode voltar p/ failover
// de outro número (bug-door #1). NÃO chama fila.reapStalePedidos cegamente (ela
// reapresenta TUDO); reimplementa a ramificação aqui, pois o JOIN com `despacho`
// é estado do domínio chips.
//
//  - NÃO-despachado            → volta elegivel (livre p/ failover). Reserva de pé.
//  - despachado, !send_chamado → ESTORNA débito + APAGA despacho + reabre failover.
//  - despachado,  send_chamado → despacho_incerto: fecha ENTREGUE conservador +
//                                tombstone + feedback/notificação. NUNCA outro número.
//
// Também varre leases de raia órfãos (delega à fila) p/ o atribuidor reagir.

import type { PrismaClient } from "@divulga/db";
import { withConta } from "@divulga/db";
import type { ContaId, Fila, GrupoId } from "@divulga/queue";

import { NOTIF_NOOP, type NotificacoesPort } from "../notificacoes/port.js";
import { diaNoFuso } from "./saldo.js";
import { varrerCobertura } from "./cobertura.js";

export interface ReaperDeps {
  db: PrismaClient;
  fila: Fila;
  /** Fuso da conta p/ derivar o dia do saldo no estorno. */
  fusoConta: string;
  /**
   * Porta de notificações (efeito colateral aditivo). Default = no-op. Emite
   * `despacho_incerto` (aviso) no ramo PÓS-ENVIO — número caiu após chamar send,
   * fechamos "entregue" conservador sem reenvio. entidadeRef = grupo do pedido.
   * Também emite `grupo_descoberto` quando o varredor de cobertura marca um pedido
   * de campanha `aguardando_cobertura` (grupo sem chip curado).
   */
  notif?: NotificacoesPort;
  now?: () => Date;
}

export interface ReaperResultado {
  /** Raias liberadas por lease órfão (o atribuidor pode reagir). */
  raiasLivres: GrupoId[];
  /** Pedidos não-despachados reabertos p/ failover. */
  reabertosFailover: string[];
  /** Pedidos despachados pré-envio estornados (débito devolvido) + reabertos. */
  estornados: string[];
  /** Pedidos pós-envio fechados conservador como entregue (despacho_incerto). */
  fechadosIncerto: string[];
  /** Grupos recém-marcados aguardando_cobertura (grupo_descoberto emitido). */
  semCobertura: GrupoId[];
}

interface ExpiradoRow {
  id_pedido: string;
  grupo_id: string;
}

interface DespachoMini {
  chipId: string;
  sendChamado: boolean;
}

export class Reaper {
  private readonly db: PrismaClient;
  private readonly fila: Fila;
  private readonly fusoConta: string;
  private readonly notif: NotificacoesPort;
  private readonly now: () => Date;

  constructor(deps: ReaperDeps) {
    this.db = deps.db;
    this.fila = deps.fila;
    this.fusoConta = deps.fusoConta;
    this.notif = deps.notif ?? NOTIF_NOOP;
    this.now = deps.now ?? (() => new Date());
  }

  async tick(contaId: string): Promise<ReaperResultado> {
    const now = this.now();
    const dia = diaNoFuso(now, this.fusoConta);

    // A. Leases de raia órfãos → libera a raia (a fila já a torna adquirível).
    const raiasLivres = await this.fila.reapStaleLeases(contaId as ContaId);

    const reabertosFailover: string[] = [];
    const estornados: string[] = [];
    const fechadosIncerto: string[] = [];
    // Grupos dos pedidos fechados-incerto, p/ notificar PÓS-COMMIT (entidade=grupo).
    const incertoGrupos: string[] = [];

    // B. Pedidos com lease de PEDIDO expirado, ramificando por despacho.
    await withConta(
      contaId,
      async (tx) => {
        const expirados = await tx.$queryRaw<ExpiradoRow[]>`
          SELECT id_pedido, grupo_id FROM pedido
          WHERE conta_id = ${contaId}
            AND estado = 'pendente' AND sub_estado = 'em_lease'
            AND disponivel_em IS NOT NULL AND disponivel_em < ${now}
          FOR UPDATE SKIP LOCKED
        `;

        for (const p of expirados) {
          const d = (await tx.despacho.findUnique({
            where: { idPedido: p.id_pedido },
            select: { chipId: true, sendChamado: true },
          })) as DespachoMini | null;

          if (!d) {
            // NÃO-DESPACHADO: número caiu antes de despachar → livre p/ failover.
            await tx.$executeRaw`
              UPDATE pedido SET sub_estado = 'elegivel', disponivel_em = NULL,
                terminal_motivo = NULL, atualizado_em = ${now}
              WHERE id_pedido = ${p.id_pedido}
            `;
            reabertosFailover.push(p.id_pedido);
          } else if (!d.sendChamado) {
            // DESPACHADO, PRÉ-ENVIO: wire não tocado → estorna + limpa + reabre.
            await tx.$executeRaw`
              UPDATE saldo_diario SET consumido = consumido - 1, atualizado_em = ${now}
              WHERE chip_id = ${d.chipId} AND dia = ${dia}::date AND consumido > 0
            `;
            await tx.$executeRaw`DELETE FROM despacho WHERE id_pedido = ${p.id_pedido}`;
            await tx.$executeRaw`
              UPDATE pedido SET sub_estado = 'elegivel', disponivel_em = NULL,
                terminal_motivo = NULL, atualizado_em = ${now}
              WHERE id_pedido = ${p.id_pedido}
            `;
            estornados.push(p.id_pedido);
          } else {
            // DESPACHADO, PÓS-ENVIO (send_chamado, sem ack): despacho_incerto →
            // fecha ENTREGUE conservador. NUNCA reabre p/ outro número. Tombstone
            // garante que a retentativa tardia do número falhe o CAS (no-op).
            await tx.$executeRaw`
              UPDATE pedido SET estado = 'entregue', sub_estado = NULL,
                terminal_motivo = 'despacho_incerto', disponivel_em = NULL,
                atualizado_em = ${now}
              WHERE id_pedido = ${p.id_pedido} AND estado = 'pendente'
            `;
            await tx.pedidoTombstone.create({
              data: {
                idPedido: p.id_pedido,
                contaId,
                estadoFinal: "entregue",
                terminalizadoEm: now,
              },
            });
            fechadosIncerto.push(p.id_pedido);
            incertoGrupos.push(p.grupo_id);
          }
        }
      },
      this.db,
    );

    // NOTIFICAÇÃO PÓS-COMMIT (efeito colateral aditivo): cada pedido fechado como
    // despacho_incerto avisa o usuário (aviso informativo, anti-duplicata já
    // aplicada; coalesce por grupo na janela do catálogo). Best-effort.
    for (const grupoId of incertoGrupos) {
      await this.notif.emitir({ tipo: "despacho_incerto", entidadeRef: grupoId });
    }

    // C. VARREDOR DE COBERTURA — pedidos de campanha `elegivel` em grupos sem chip
    //    curado viram `aguardando_cobertura` (destrava o gate de grupo_descoberto)
    //    e o link-status fecha sem travar em ⌛. PÓS-COMMIT emite a notificação por
    //    grupo recém-descoberto (o emitir() reconfere o gate — agora true). Best-effort.
    const descobertos = await varrerCobertura(
      { db: this.db, now: this.now },
      contaId,
    );
    const gruposDescobertos = [...new Set(descobertos.map((d) => d.grupoId))];
    for (const grupoId of gruposDescobertos) {
      await this.notif.emitir({ tipo: "grupo_descoberto", entidadeRef: grupoId });
    }

    return {
      raiasLivres,
      reabertosFailover,
      estornados,
      fechadosIncerto,
      semCobertura: gruposDescobertos as GrupoId[],
    };
  }
}
