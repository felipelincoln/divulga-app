// DESPACHO — o passo ATÔMICO e idempotente do envio. DESIGN §2 / §4.
//
// Fecha o bug-door #1 (double-send/double-count): o DÉBITO de saldo e o REGISTRO
// de despacho commitam na MESMA transação que segura o pedido FOR UPDATE e o marca
// `em_lease` — via o seam `aoReservar` da fila. Failover só move pedidos
// NÃO-despachados; um pedido despachado fica PRESO ao seu número (só ele retenta).
//
// Fecha o bug-door #2 (duplicata no grupo): messageId = f(id_pedido) determinístico
// (a retentativa do mesmo número reusa o mesmo messageId → WhatsApp deduplica) e
// `send_chamado` é marcado ANTES de tocar o transporte (barreira pré/pós-envio).

import type { Prisma, PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import type { ChipId, JobId, Reservation } from "@divulga/queue";

import { deriveMessageId } from "./message-id.js";

/** Registro de despacho já gravado (lido por id_pedido). */
export interface DispatchRow {
  jobId: string;
  chipId: string;
  messageId: string;
  sendCalled: boolean;
  ackReceived: boolean;
}

export interface DispatchStoreDeps {
  db: PrismaClient;
}

/**
 * Loja do estado de despacho do domínio chips. Compõe o passo atômico (dentro da
 * TX da reserva) e os passos curtos pós-reserva (send_chamado / ack / estorno).
 */
export class DispatchStore {
  private readonly db: PrismaClient;

  constructor(deps: DispatchStoreDeps) {
    this.db = deps.db;
  }

  /**
   * Passo ATÔMICO de despacho — roda DENTRO da TX da reserva (callback aoReservar).
   * Ordem: (a) débito condicional do saldo (UPDATE consumido<limite), (b) INSERT
   * despacho idempotente por id_pedido (ON CONFLICT DO NOTHING).
   *
   * Devolve `{abortar:true}` SE o saldo zerou na corrida (0 linhas no débito) →
   * a fila faz rollback limpo e a raia segue intacta (chip lotado).
   */
  async dispatchInTx(
    tx: Prisma.TransactionClient,
    reservation: Reservation,
    chipId: ChipId,
    day: Date,
    now: Date,
  ): Promise<{ abort?: boolean }> {
    const messageId = deriveMessageId(reservation.job_id);

    // (a) DÉBITO atômico e condicional: só debita se ainda há saldo. NUNCA estoura.
    const deb = await tx.$executeRaw`
      UPDATE daily_balance
      SET consumed = consumed + 1, updated_at = ${now}
      WHERE chip_id = ${chipId} AND day = ${day}::date
        AND consumed < effective_limit
    `;
    if (deb === 0) return { abort: true }; // lotou na corrida → rollback limpo

    // (b) REGISTRO de despacho — idempotente pelo id_pedido. send_chamado/ack=false.
    await tx.$executeRaw`
      INSERT INTO dispatch
        (job_id, account_id, chip_id, message_id, batch_id,
         send_called, ack_received, dispatched_at, created_at, updated_at)
      VALUES (${reservation.job_id}, ${reservation.job.account_id}, ${chipId},
              ${messageId}, ${reservation.job.batch_id},
              false, false, ${now}, ${now}, ${now})
      ON CONFLICT (job_id) DO NOTHING
    `;
    return {};
  }

  /** Lê o registro de despacho de um pedido (null se ainda não-despachado). */
  async readDispatch(
    accountId: string,
    jobId: JobId,
  ): Promise<DispatchRow | null> {
    return withAccount(
      accountId,
      async (tx) => {
        const d = await tx.dispatch.findUnique({
          where: { jobId },
          select: {
            jobId: true,
            chipId: true,
            messageId: true,
            sendCalled: true,
            ackReceived: true,
          },
        });
        return d as DispatchRow | null;
      },
      this.db,
    );
  }

  /**
   * BARREIRA pré/pós-envio: marca send_chamado=true em commit curto e isolado.
   * Só DEPOIS deste commit o transporte é tocado. Queda após isto ⇒ despacho_incerto.
   */
  async markSendCalled(accountId: string, jobId: JobId, now: Date): Promise<void> {
    await withAccount(
      accountId,
      (tx) => tx.$executeRaw`
        UPDATE dispatch SET send_called = true, updated_at = ${now}
        WHERE job_id = ${jobId}
      `,
      this.db,
    );
  }

  /**
   * Reverte send_chamado=false — usado no caso NotConnected SÍNCRONO (o wire
   * comprovadamente não foi tocado). Preserva o invariante "send_chamado ⇒ wire
   * possivelmente tocado": se o número morrer agora, o reaper reabre failover.
   */
  async revertSendCalled(accountId: string, jobId: JobId, now: Date): Promise<void> {
    await withAccount(
      accountId,
      (tx) => tx.$executeRaw`
        UPDATE dispatch SET send_called = false, updated_at = ${now}
        WHERE job_id = ${jobId}
      `,
      this.db,
    );
  }

  /** Marca ack_recebido=true após o SendAck (antes de fechar o pedido na fila). */
  async markAckReceived(accountId: string, jobId: JobId, now: Date): Promise<void> {
    await withAccount(
      accountId,
      (tx) => tx.$executeRaw`
        UPDATE dispatch SET ack_received = true, updated_at = ${now}
        WHERE job_id = ${jobId}
      `,
      this.db,
    );
  }
}
