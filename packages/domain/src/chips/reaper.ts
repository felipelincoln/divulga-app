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
import { withAccount } from "@divulga/db";
import type { AccountId, Queue, GroupId } from "@divulga/queue";

import { NOTIF_NOOP, type NotificationsPort } from "../notificacoes/port.js";
import { dayInTz } from "./saldo.js";
import { sweepCoverage } from "./cobertura.js";

export interface ReaperDeps {
  db: PrismaClient;
  queue: Queue;
  /** Fuso da conta p/ derivar o dia do saldo no estorno. */
  accountTz: string;
  /**
   * Porta de notificações (efeito colateral aditivo). Default = no-op. Emite
   * `despacho_incerto` (aviso) no ramo PÓS-ENVIO — número caiu após chamar send,
   * fechamos "entregue" conservador sem reenvio. entidadeRef = grupo do pedido.
   * Também emite `grupo_descoberto` quando o varredor de cobertura marca um pedido
   * de campanha `aguardando_cobertura` (grupo sem chip curado).
   */
  notif?: NotificationsPort;
  now?: () => Date;
}

export interface ReaperResult {
  /** Raias liberadas por lease órfão (o atribuidor pode reagir). */
  freeLanes: GroupId[];
  /** Pedidos não-despachados reabertos p/ failover. */
  reopenedFailover: string[];
  /** Pedidos despachados pré-envio estornados (débito devolvido) + reabertos. */
  reverted: string[];
  /** Pedidos pós-envio fechados conservador como entregue (despacho_incerto). */
  closedUncertain: string[];
  /** Grupos recém-marcados aguardando_cobertura (grupo_descoberto emitido). */
  noCoverage: GroupId[];
}

interface ExpiredRow {
  job_id: string;
  group_id: string;
}

interface DispatchMini {
  chipId: string;
  sendCalled: boolean;
}

export class Reaper {
  private readonly db: PrismaClient;
  private readonly queue: Queue;
  private readonly accountTz: string;
  private readonly notif: NotificationsPort;
  private readonly now: () => Date;

  constructor(deps: ReaperDeps) {
    this.db = deps.db;
    this.queue = deps.queue;
    this.accountTz = deps.accountTz;
    this.notif = deps.notif ?? NOTIF_NOOP;
    this.now = deps.now ?? (() => new Date());
  }

  async tick(accountId: string): Promise<ReaperResult> {
    const now = this.now();
    const day = dayInTz(now, this.accountTz);

    // A. Leases de raia órfãos → libera a raia (a fila já a torna adquirível).
    const freeLanes = await this.queue.reapStaleLeases(accountId as AccountId);

    const reopenedFailover: string[] = [];
    const reverted: string[] = [];
    const closedUncertain: string[] = [];
    // Grupos dos pedidos fechados-incerto, p/ notificar PÓS-COMMIT (entidade=grupo).
    const uncertainGroups: string[] = [];

    // B. Pedidos com lease de PEDIDO expirado, ramificando por despacho.
    await withAccount(
      accountId,
      async (tx) => {
        const expired = await tx.$queryRaw<ExpiredRow[]>`
          SELECT id_pedido, grupo_id FROM pedido
          WHERE conta_id = ${accountId}
            AND estado = 'pendente' AND sub_estado = 'em_lease'
            AND disponivel_em IS NOT NULL AND disponivel_em < ${now}
          FOR UPDATE SKIP LOCKED
        `;

        for (const p of expired) {
          const d = (await tx.dispatch.findUnique({
            where: { jobId: p.job_id },
            select: { chipId: true, sendCalled: true },
          })) as DispatchMini | null;

          if (!d) {
            // NÃO-DESPACHADO: número caiu antes de despachar → livre p/ failover.
            await tx.$executeRaw`
              UPDATE pedido SET sub_estado = 'elegivel', disponivel_em = NULL,
                terminal_motivo = NULL, atualizado_em = ${now}
              WHERE id_pedido = ${p.job_id}
            `;
            reopenedFailover.push(p.job_id);
          } else if (!d.sendCalled) {
            // DESPACHADO, PRÉ-ENVIO: wire não tocado → estorna + limpa + reabre.
            await tx.$executeRaw`
              UPDATE saldo_diario SET consumido = consumido - 1, atualizado_em = ${now}
              WHERE chip_id = ${d.chipId} AND dia = ${day}::date AND consumido > 0
            `;
            await tx.$executeRaw`DELETE FROM despacho WHERE id_pedido = ${p.job_id}`;
            await tx.$executeRaw`
              UPDATE pedido SET sub_estado = 'elegivel', disponivel_em = NULL,
                terminal_motivo = NULL, atualizado_em = ${now}
              WHERE id_pedido = ${p.job_id}
            `;
            reverted.push(p.job_id);
          } else {
            // DESPACHADO, PÓS-ENVIO (send_chamado, sem ack): despacho_incerto →
            // fecha ENTREGUE conservador. NUNCA reabre p/ outro número. Tombstone
            // garante que a retentativa tardia do número falhe o CAS (no-op).
            await tx.$executeRaw`
              UPDATE pedido SET estado = 'entregue', sub_estado = NULL,
                terminal_motivo = 'despacho_incerto', disponivel_em = NULL,
                atualizado_em = ${now}
              WHERE id_pedido = ${p.job_id} AND estado = 'pendente'
            `;
            await tx.jobTombstone.create({
              data: {
                jobId: p.job_id,
                accountId,
                finalState: "delivered",
                terminalizedAt: now,
              },
            });
            closedUncertain.push(p.job_id);
            uncertainGroups.push(p.group_id);
          }
        }
      },
      this.db,
    );

    // NOTIFICAÇÃO PÓS-COMMIT (efeito colateral aditivo): cada pedido fechado como
    // despacho_incerto avisa o usuário (aviso informativo, anti-duplicata já
    // aplicada; coalesce por grupo na janela do catálogo). Best-effort.
    for (const groupId of uncertainGroups) {
      await this.notif.emit({ type: "dispatch_uncertain", entityRef: groupId });
    }

    // C. VARREDOR DE COBERTURA — pedidos de campanha `elegivel` em grupos sem chip
    //    curado viram `aguardando_cobertura` (destrava o gate de grupo_descoberto)
    //    e o link-status fecha sem travar em ⌛. PÓS-COMMIT emite a notificação por
    //    grupo recém-descoberto (o emitir() reconfere o gate — agora true). Best-effort.
    const discovered = await sweepCoverage(
      { db: this.db, now: this.now },
      accountId,
    );
    const discoveredGroups = [...new Set(discovered.map((d) => d.groupId))];
    for (const groupId of discoveredGroups) {
      await this.notif.emit({ type: "group_discovered", entityRef: groupId });
    }

    return {
      freeLanes,
      reopenedFailover,
      reverted,
      closedUncertain,
      noCoverage: discoveredGroups as GroupId[],
    };
  }
}
