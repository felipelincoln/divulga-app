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

import type { Jid, SendContent, SendErroResultado } from "@divulga/contracts";
// Ids no sabor que os objetos da fila carregam (casa Reserva sem casts).
import type { ChipId, ContaId, Fila, GrupoId, Reserva } from "@divulga/queue";
import type { TransporteEtiquetado } from "@divulga/transport";

import { Cadencia } from "./cadencia.js";
import { DespachoStore } from "./despacho.js";
import { derivarMessageId } from "./message-id.js";

export interface ChipSnapshot {
  id: ChipId;
  contaId: string;
  /** JID do destino por grupo (membership). */
  jidDoGrupo: (grupo: GrupoId) => Jid;
}

export interface ChipRunnerDeps {
  chip: ChipSnapshot;
  fila: Fila;
  transport: TransporteEtiquetado;
  despachoStore: DespachoStore;
  cadencia: Cadencia;
  /** Grupos que o chip cobre AGORA (membership × atribuição). */
  raias: () => GrupoId[];
  /** Está a sessão aberta? (gate de sessão) */
  sessaoAberta: () => boolean;
  /** Saldo restante do dia (>0 = pode enviar). */
  saldoRestante: () => Promise<number>;
  /** Dia do saldo no fuso da conta (chave do débito atômico). */
  dia: () => Date;
  /** TTL do lease do pedido neste pull. */
  leaseTtlMs: number;
  /** TTL do lease de raia ao adquirir. */
  leaseRaiaTtlMs: number;
  /** Espera quando lotado (até reset diário, aproximado). */
  esperaLotadoMs?: number;
  /** Backoff curto quando o pull volta null (raia vazia/disputada). */
  backoffVazioMs?: number;
  /** Teto de retentativas do MESMO número p/ um pedido antes de nack. */
  tetoRetentativas?: number;
  /**
   * Hook OPCIONAL pós-ack bem-sucedido (efeito colateral aditivo). O runner é
   * domínio puro e não conhece SSE/`bus`; a fiação (apps/workers) liga isto a
   * `pub.saldo(chipId, ...)`. Best-effort: NÃO altera o caminho de envio.
   */
  onEnvioOk?: (chipId: ChipId) => void;
  /**
   * Hook OPCIONAL pós-reserva (antes do envio). Recebe as raias cujo lease_raia
   * ESTE chip detém AGORA (grupo + epoch), tal como devolvido por
   * reservarProximo. A fiação (apps/workers) usa isto p/ alimentar o heartbeat
   * de lease de raia (renovarLeaseRaia exige o epoch exato) e o leaseGuard do
   * socket. Best-effort/aditivo: NÃO altera o caminho de envio.
   */
  onRaiasDetidas?: (raias: ReadonlyArray<{ grupo: GrupoId; epoch: number }>) => void;
  /**
   * Hook OPCIONAL pós-ack confirmado (efeito colateral aditivo). Quando o ack do
   * pedido finalmente chega, controles/reverter pode ter marcado um
   * "revogar-ao-confirmar" para ele: a fiação (apps/workers) liga isto a
   * `revogarAoConfirmar`, que dispara o revoke agora. Best-effort/aditivo: NÃO
   * altera o caminho de envio. No-op quando não há marca pendente.
   */
  aoConfirmarAck?: (idPedido: string) => void;
  /**
   * Auto-cura de membership: o send PROVOU que o chip não está mais no grupo
   * (NotParticipant) → persistir participa=false (e reavaliar membership).
   * Best-effort; não altera o caminho de envio. §refresh-membros.
   */
  aoNaoParticipante?: (chipId: ChipId, grupoId: GrupoId) => void;
  now?: () => Date;
  sleep?: (ms: number, sinal: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, sinal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(onDone, ms);
    function onDone(): void {
      clearTimeout(t);
      sinal.removeEventListener("abort", onDone);
      resolve();
    }
    sinal.addEventListener("abort", onDone, { once: true });
  });
}

export class ChipRunner {
  private readonly d: ChipRunnerDeps;
  private readonly now: () => Date;
  private readonly sleep: (ms: number, s: AbortSignal) => Promise<void>;
  /** Contagem de retentativas do MESMO número por pedido. */
  private readonly retentativas = new Map<string, number>();

  constructor(deps: ChipRunnerDeps) {
    this.d = deps;
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /** Roda o loop até o AbortSignal disparar. */
  async run(sinal: AbortSignal): Promise<void> {
    while (!sinal.aborted) {
      await this.tickConsumo(sinal);
    }
  }

  /** Uma iteração do loop (exposta p/ testes determinísticos). */
  async tickConsumo(sinal: AbortSignal): Promise<void> {
    // 1. Gate de sessão.
    if (!this.d.sessaoAberta()) {
      await this.sleep(this.d.backoffVazioMs ?? 300, sinal);
      return;
    }

    // 2. Gate de cadência — espera o piso (nunca puxa antes da hora).
    const espera = this.d.cadencia.esperaMs(this.d.chip.id, this.now());
    if (espera > 0) {
      await this.sleep(espera, sinal);
      return;
    }

    // 3. Gate de saldo — chip lotado solta raias e dorme até o reset.
    const saldo = await this.d.saldoRestante();
    if (saldo <= 0) {
      await this.sleep(this.d.esperaLotadoMs ?? 60_000, sinal);
      return;
    }

    // 4. Reservar + Despachar (SEAM atômico).
    const dia = this.d.dia();
    const now = this.now();
    const reserva = await this.d.fila.reservarProximo({
      conta_id: this.d.chip.contaId as ContaId,
      owner: this.d.chip.id,
      raias: this.d.raias(),
      lease_ttl_ms: this.d.leaseTtlMs,
      adquirir_lease: true,
      lease_raia_ttl_ms: this.d.leaseRaiaTtlMs,
      aoReservar: (tx, r) =>
        this.d.despachoStore.despacharNaTx(tx, r, this.d.chip.id, dia, now),
    });

    // 5. null → raia vazia/disputada ou saldo zerou na corrida.
    if (!reserva) {
      await this.sleep(this.d.backoffVazioMs ?? 300, sinal);
      return;
    }

    // 5b. Aprende as raias detidas (epoch atual) p/ o heartbeat renovar o lease
    //     com o epoch exato — sem isto a raia expira com o socket vivo
    //     (split-brain sob o piso de cadência). Aditivo/best-effort.
    this.d.onRaiasDetidas?.(reserva.raias_detidas);

    // 6. send_chamado + envio.
    await this.enviar(reserva, sinal);
  }

  private async enviar(reserva: Reserva, sinal: AbortSignal): Promise<void> {
    const contaId = this.d.chip.contaId;
    const idPedido = reserva.id_pedido;
    const messageId = derivarMessageId(idPedido);
    const jid = this.d.chip.jidDoGrupo(reserva.grupo_id);
    const content = reserva.pedido.post as SendContent;

    // BARREIRA: marca send_chamado ANTES de tocar o transporte.
    await this.d.despachoStore.marcarSendChamado(contaId, idPedido, this.now());

    try {
      await this.d.transport.send(jid, content, messageId);
    } catch (e) {
      await this.tratarErroSend(reserva, e as SendErroResultado);
      return;
    }

    // Sucesso: ack_recebido + fecha o pedido na fila (entregue) + agenda próximo.
    await this.d.despachoStore.marcarAckRecebido(contaId, idPedido, this.now());
    await this.d.fila.ack(contaId as ContaId, {
      tipo: "ack",
      id_pedido: idPedido,
      terminal: "entregue",
    });
    this.retentativas.delete(idPedido);
    this.d.cadencia.registrarEnvio(this.d.chip.id, this.now());
    // Hook aditivo pós-ack (publica saldo ao vivo na borda; no-op se não fiado).
    this.d.onEnvioOk?.(this.d.chip.id);
    // Hook aditivo pós-ack: dispara revogar-ao-confirmar p/ este pedido (controles
    // pode tê-lo marcado "em voo"). No-op se não fiado / sem marca pendente.
    this.d.aoConfirmarAck?.(idPedido);
    void sinal;
  }

  private async tratarErroSend(reserva: Reserva, erro: SendErroResultado): Promise<void> {
    const contaId = this.d.chip.contaId;
    const idPedido = reserva.id_pedido;
    const tipo = erro?.erro;

    if (tipo === "NotConnected") {
      // Wire NÃO tocado (erro síncrono pré-wire). Reverte send_chamado e re-loop;
      // se o número morrer agora, o reaper vê despachado sem send_chamado →
      // reabre failover (preserva "send_chamado ⇒ wire possivelmente tocado").
      await this.d.despachoStore.reverterSendChamado(contaId, idPedido, this.now());
      return;
    }

    if (tipo === "NotParticipant") {
      // Membership apodreceu p/ este número. O pedido está PRESO a ele e ele não
      // entrega → falha definitiva deste número p/ este pedido → nack terminal.
      await this.d.fila.nack(contaId as ContaId, {
        tipo: "nack",
        id_pedido: idPedido,
        terminal: "nao_entregue",
        motivo: "nao_participante",
      });
      this.retentativas.delete(idPedido);
      // Prova em runtime de que o chip saiu do grupo → auto-cura a cobertura.
      this.d.aoNaoParticipante?.(this.d.chip.id, reserva.grupo_id);
      return;
    }

    // SendFailed / exceção: o wire PODE ter sido tocado. NÃO reenviar por outro
    // número. Retenta no MESMO número até o teto; depois nack terminal.
    const n = (this.retentativas.get(idPedido) ?? 0) + 1;
    this.retentativas.set(idPedido, n);
    const teto = this.d.tetoRetentativas ?? 3;
    if (n >= teto) {
      await this.d.fila.nack(contaId as ContaId, {
        tipo: "nack",
        id_pedido: idPedido,
        terminal: "nao_entregue",
        motivo: `send_falhou_${teto}x`,
      });
      this.retentativas.delete(idPedido);
    }
    // Senão: deixa o lease do pedido expirar; o MESMO número retenta (reusa
    // messageId; WhatsApp deduplica). O reaper não reabre p/ outro número.
  }
}
