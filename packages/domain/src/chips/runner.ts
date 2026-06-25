// CHIP RUNNER — o loop de consumo de UM chip. DESIGN §1 / §4.
//
// Loop assíncrono dirigido por relógio (nunca busy-wait). Dono de: 1 Transport,
// 1 conjunto de raias, 1 máquina de sessão, 1 cadência. Ordem canônica:
//
//   gate sessão → gate cadência → gate saldo →
//   [TX: FOR UPDATE SKIP LOCKED → em_lease → débito + INSERT despacho → commit] →
//   send_chamado=true (commit) → transport.send → ack_recebido + fila.ack →
//   registrarEnvio(piso+jitter).
//
// Caminhos de falha tratados em §4 (NotConnected/NotParticipant/SendFailed,
// saldo zerou na corrida). Heartbeat de lease de raia roda em paralelo.

import type { Jid, SendContent, SendErrorResult } from "@divulga/contracts";
// Ids no sabor que os objetos da fila carregam (casa Reserva sem casts).
import type { ChipId, AccountId, Queue, GroupId, Reservation } from "@divulga/queue";
import type { LabeledTransport } from "@divulga/transport";

import { Cadence } from "./cadencia.js";
import { DispatchStore } from "./despacho.js";
import { deriveMessageId } from "./message-id.js";

export interface ChipSnapshot {
  id: ChipId;
  accountId: string;
  /** JID do destino por grupo (membership). */
  groupJid: (group: GroupId) => Jid;
}

export interface ChipRunnerDeps {
  chip: ChipSnapshot;
  queue: Queue;
  transport: LabeledTransport;
  dispatchStore: DispatchStore;
  cadence: Cadence;
  /** Grupos que o chip cobre AGORA (membership × atribuição). */
  lanes: () => GroupId[];
  /** Está a sessão aberta? (gate de sessão) */
  sessionOpen: () => boolean;
  /** Saldo restante do dia (>0 = pode enviar). */
  remainingBalance: () => Promise<number>;
  /** Dia do saldo no fuso da conta (chave do débito atômico). */
  day: () => Date;
  /** TTL do lease do pedido neste pull. */
  leaseTtlMs: number;
  /** TTL do lease de raia ao adquirir. */
  laneLeaseTtlMs: number;
  /** Espera quando lotado (até reset diário, aproximado). */
  fullWaitMs?: number;
  /** Backoff curto quando o pull volta null (raia vazia/disputada). */
  emptyBackoffMs?: number;
  /** Teto de retentativas do MESMO número p/ um pedido antes de nack. */
  retryCap?: number;
  /**
   * Hook OPCIONAL pós-ack bem-sucedido (efeito colateral aditivo). O runner é
   * domínio puro e não conhece SSE/`bus`; a fiação (apps/workers) liga isto a
   * `pub.saldo(chipId, ...)`. Best-effort: NÃO altera o caminho de envio.
   */
  onSendOk?: (chipId: ChipId) => void;
  /**
   * Hook OPCIONAL pós-reserva (antes do envio). Recebe as raias cujo lease_raia
   * ESTE chip detém AGORA (grupo + epoch), tal como devolvido por
   * reservarProximo. A fiação (apps/workers) usa isto p/ alimentar o heartbeat
   * de lease de raia (renovarLeaseRaia exige o epoch exato) e o leaseGuard do
   * socket. Best-effort/aditivo: NÃO altera o caminho de envio.
   */
  onHeldLanes?: (lanes: ReadonlyArray<{ group: GroupId; epoch: number }>) => void;
  /**
   * Hook OPCIONAL pós-ack confirmado (efeito colateral aditivo). Quando o ack do
   * pedido finalmente chega, controles/reverter pode ter marcado um
   * "revogar-ao-confirmar" para ele: a fiação (apps/workers) liga isto a
   * `revogarAoConfirmar`, que dispara o revoke agora. Best-effort/aditivo: NÃO
   * altera o caminho de envio. No-op quando não há marca pendente.
   */
  onAckConfirmed?: (jobId: string) => void;
  /**
   * Auto-cura de membership: o send PROVOU que o chip não está mais no grupo
   * (NotParticipant) → persistir participa=false (e reavaliar membership).
   * Best-effort; não altera o caminho de envio. §refresh-membros.
   */
  onNotParticipant?: (chipId: ChipId, groupId: GroupId) => void;
  now?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(onDone, ms);
    function onDone(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", onDone);
      resolve();
    }
    signal.addEventListener("abort", onDone, { once: true });
  });
}

export class ChipRunner {
  private readonly d: ChipRunnerDeps;
  private readonly now: () => Date;
  private readonly sleep: (ms: number, s: AbortSignal) => Promise<void>;
  /** Contagem de retentativas do MESMO número por pedido. */
  private readonly retries = new Map<string, number>();

  constructor(deps: ChipRunnerDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /** Roda o loop até o AbortSignal disparar. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.consumptionTick(signal);
    }
  }

  /** Uma iteração do loop (exposta p/ testes determinísticos). */
  async consumptionTick(signal: AbortSignal): Promise<void> {
    // 1. Gate de sessão.
    if (!this.d.sessionOpen()) {
      await this.sleep(this.d.emptyBackoffMs ?? 300, signal);
      return;
    }

    // 2. Gate de cadência — espera o piso (nunca puxa antes da hora).
    const wait = this.d.cadence.waitMs(this.d.chip.id, this.now());
    if (wait > 0) {
      await this.sleep(wait, signal);
      return;
    }

    // 3. Gate de saldo — chip lotado solta raias e dorme até o reset.
    const balance = await this.d.remainingBalance();
    if (balance <= 0) {
      await this.sleep(this.d.fullWaitMs ?? 60_000, signal);
      return;
    }

    // 4. Reservar + Despachar (SEAM atômico).
    const day = this.d.day();
    const now = this.now();
    const reservation = await this.d.queue.reserveNext({
      account_id: this.d.chip.accountId as AccountId,
      owner: this.d.chip.id,
      lanes: this.d.lanes(),
      lease_ttl_ms: this.d.leaseTtlMs,
      acquire_lease: true,
      lane_lease_ttl_ms: this.d.laneLeaseTtlMs,
      onReserve: (tx, r) =>
        this.d.dispatchStore.dispatchInTx(tx, r, this.d.chip.id, day, now),
    });

    // 5. null → raia vazia/disputada ou saldo zerou na corrida.
    if (!reservation) {
      await this.sleep(this.d.emptyBackoffMs ?? 300, signal);
      return;
    }

    // 5b. Aprende as raias detidas (epoch atual) p/ o heartbeat renovar o lease
    //     com o epoch exato — sem isto a raia expira com o socket vivo
    //     (split-brain sob o piso de cadência). Aditivo/best-effort.
    this.d.onHeldLanes?.(reservation.held_lanes);

    // 6. send_chamado + envio.
    await this.send(reservation, signal);
  }

  private async send(reservation: Reservation, signal: AbortSignal): Promise<void> {
    const accountId = this.d.chip.accountId;
    const jobId = reservation.job_id;
    const messageId = deriveMessageId(jobId);
    const jid = this.d.chip.groupJid(reservation.group_id);
    const content = reservation.job.post as SendContent;

    // BARREIRA: marca send_chamado ANTES de tocar o transporte.
    await this.d.dispatchStore.markSendCalled(accountId, jobId, this.now());

    try {
      await this.d.transport.send(jid, content, messageId);
    } catch (e) {
      await this.handleSendError(reservation, e as SendErrorResult);
      return;
    }

    // Sucesso: ack_recebido + fecha o pedido na fila (entregue) + agenda próximo.
    await this.d.dispatchStore.markAckReceived(accountId, jobId, this.now());
    await this.d.queue.ack(accountId as AccountId, {
      type: "ack",
      job_id: jobId,
      terminal: "delivered",
    });
    this.retries.delete(jobId);
    this.d.cadence.registerSend(this.d.chip.id, this.now());
    // Hook aditivo pós-ack (publica saldo ao vivo na borda; no-op se não fiado).
    this.d.onSendOk?.(this.d.chip.id);
    // Hook aditivo pós-ack: dispara revogar-ao-confirmar p/ este pedido (controles
    // pode tê-lo marcado "em voo"). No-op se não fiado / sem marca pendente.
    this.d.onAckConfirmed?.(jobId);
    void signal;
  }

  private async handleSendError(reservation: Reservation, error: SendErrorResult): Promise<void> {
    const accountId = this.d.chip.accountId;
    const jobId = reservation.job_id;
    const type = error?.error;

    if (type === "NotConnected") {
      // Wire NÃO tocado (erro síncrono pré-wire). Reverte send_chamado e re-loop;
      // se o número morrer agora, o reaper vê despachado sem send_chamado →
      // reabre failover (preserva "send_chamado ⇒ wire possivelmente tocado").
      await this.d.dispatchStore.revertSendCalled(accountId, jobId, this.now());
      return;
    }

    if (type === "NotParticipant") {
      // Membership apodreceu p/ este número. O pedido está PRESO a ele e ele não
      // entrega → falha definitiva deste número p/ este pedido → nack terminal.
      await this.d.queue.nack(accountId as AccountId, {
        type: "nack",
        job_id: jobId,
        terminal: "not_delivered",
        reason: "not_participant",
      });
      this.retries.delete(jobId);
      // Prova em runtime de que o chip saiu do grupo → auto-cura a cobertura.
      this.d.onNotParticipant?.(this.d.chip.id, reservation.group_id);
      return;
    }

    // SendFailed / exceção: o wire PODE ter sido tocado. NÃO reenviar por outro
    // número. Retenta no MESMO número até o teto; depois nack terminal.
    const n = (this.retries.get(jobId) ?? 0) + 1;
    this.retries.set(jobId, n);
    const cap = this.d.retryCap ?? 3;
    if (n >= cap) {
      await this.d.queue.nack(accountId as AccountId, {
        type: "nack",
        job_id: jobId,
        terminal: "not_delivered",
        reason: `send_falhou_${cap}x`,
      });
      this.retries.delete(jobId);
    }
    // Senão: deixa o lease do pedido expirar; o MESMO número retenta (reusa
    // messageId; WhatsApp deduplica). O reaper não reabre p/ outro número.
  }
}
