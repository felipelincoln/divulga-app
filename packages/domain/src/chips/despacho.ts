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
import { withConta } from "@divulga/db";
import type { ChipId, IdPedido, Reserva } from "@divulga/queue";

import { derivarMessageId } from "./message-id.js";

/** Registro de despacho já gravado (lido por id_pedido). */
export interface DespachoRow {
  idPedido: string;
  chipId: string;
  messageId: string;
  sendChamado: boolean;
  ackRecebido: boolean;
}

export interface DespachoStoreDeps {
  db: PrismaClient;
}

/**
 * Loja do estado de despacho do domínio chips. Compõe o passo atômico (dentro da
 * TX da reserva) e os passos curtos pós-reserva (send_chamado / ack / estorno).
 */
export class DespachoStore {
  private readonly db: PrismaClient;

  constructor(deps: DespachoStoreDeps) {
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
  async despacharNaTx(
    tx: Prisma.TransactionClient,
    reserva: Reserva,
    chipId: ChipId,
    dia: Date,
    now: Date,
  ): Promise<{ abortar?: boolean }> {
    const messageId = derivarMessageId(reserva.id_pedido);

    // (a) DÉBITO atômico e condicional: só debita se ainda há saldo. NUNCA estoura.
    const deb = await tx.$executeRaw`
      UPDATE saldo_diario
      SET consumido = consumido + 1, atualizado_em = ${now}
      WHERE chip_id = ${chipId} AND dia = ${dia}::date
        AND consumido < limite_efetivo
    `;
    if (deb === 0) return { abortar: true }; // lotou na corrida → rollback limpo

    // (b) REGISTRO de despacho — idempotente pelo id_pedido. send_chamado/ack=false.
    await tx.$executeRaw`
      INSERT INTO despacho
        (id_pedido, conta_id, chip_id, message_id, batch_id,
         send_chamado, ack_recebido, despachado_em, criado_em, atualizado_em)
      VALUES (${reserva.id_pedido}, ${reserva.pedido.conta_id}, ${chipId},
              ${messageId}, ${reserva.pedido.batch_id},
              false, false, ${now}, ${now}, ${now})
      ON CONFLICT (id_pedido) DO NOTHING
    `;
    return {};
  }

  /** Lê o registro de despacho de um pedido (null se ainda não-despachado). */
  async lerDespacho(
    contaId: string,
    idPedido: IdPedido,
  ): Promise<DespachoRow | null> {
    return withConta(
      contaId,
      async (tx) => {
        const d = await tx.despacho.findUnique({
          where: { idPedido },
          select: {
            idPedido: true,
            chipId: true,
            messageId: true,
            sendChamado: true,
            ackRecebido: true,
          },
        });
        return d as DespachoRow | null;
      },
      this.db,
    );
  }

  /**
   * BARREIRA pré/pós-envio: marca send_chamado=true em commit curto e isolado.
   * Só DEPOIS deste commit o transporte é tocado. Queda após isto ⇒ despacho_incerto.
   */
  async marcarSendChamado(contaId: string, idPedido: IdPedido, now: Date): Promise<void> {
    await withConta(
      contaId,
      (tx) => tx.$executeRaw`
        UPDATE despacho SET send_chamado = true, atualizado_em = ${now}
        WHERE id_pedido = ${idPedido}
      `,
      this.db,
    );
  }

  /**
   * Reverte send_chamado=false — usado no caso NotConnected SÍNCRONO (o wire
   * comprovadamente não foi tocado). Preserva o invariante "send_chamado ⇒ wire
   * possivelmente tocado": se o número morrer agora, o reaper reabre failover.
   */
  async reverterSendChamado(contaId: string, idPedido: IdPedido, now: Date): Promise<void> {
    await withConta(
      contaId,
      (tx) => tx.$executeRaw`
        UPDATE despacho SET send_chamado = false, atualizado_em = ${now}
        WHERE id_pedido = ${idPedido}
      `,
      this.db,
    );
  }

  /** Marca ack_recebido=true após o SendAck (antes de fechar o pedido na fila). */
  async marcarAckRecebido(contaId: string, idPedido: IdPedido, now: Date): Promise<void> {
    await withConta(
      contaId,
      (tx) => tx.$executeRaw`
        UPDATE despacho SET ack_recebido = true, atualizado_em = ${now}
        WHERE id_pedido = ${idPedido}
      `,
      this.db,
    );
  }
}
