// Tipos públicos de @divulga/queue — a API do substrato FILA.
//
// A fila é PASSIVA e PUXADA: guarda / entrega-uma-vez / consumo-exclusivo-por-raia.
// NÃO empurra. NÃO conhece chip/produto/campanha (o `post` viaja opaco dentro do
// Pedido). Só oferece os primitivos: depositar / cancelar / reservarProximo /
// ack / nack + ciclo de lease de raia + tick de gating + roteamento de feedback.
//
// Todos os tipos de domínio (Pedido, Cancelamento, ChipAck/ChipNack,
// FeedbackTerminal, ids branded) vêm de @divulga/contracts — a fonte única.

import type {
  TerminalFeedback,
  Job,
  DispatchRecord,
} from "@divulga/contracts";
import type { Prisma } from "@divulga/db";

// NOTA SOBRE BRANDS: @divulga/contracts expõe DOIS sabores de id branded — os
// tipos manuais exportados (IdPedido = string & {__brand}) e os Zod-inferidos
// que os OBJETOS realmente carregam (string & BRAND<...>, vindos dos schemas).
// Os objetos que fluem pela fila (Pedido, ChipAck, Cancelamento,
// FeedbackTerminal) usam o sabor ZOD. Para um único sabor consistente em toda a
// fila — e p/ que Reserva.id_pedido case com Pedido.id_pedido sem casts —
// derivamos os ids dos campos desses objetos (sem importar zod direto).
export type JobId = Job["id_pedido"];
export type AccountId = Job["conta_id"];
export type GroupId = Job["grupo_id"];
export type ChipId = DispatchRecord["chip_id"];

// ───────────────────────────────────────────────────────────────────────────
// depositar
// ───────────────────────────────────────────────────────────────────────────

/**
 * Resultado do depósito idempotente + tombstone-aware:
 *  - depositado : pedido novo gravado (nasce elegivel ou aguardando_janela).
 *  - duplicado  : já existia (replay at-least-once do relay → no-op).
 *  - tombstoned : id já terminalizou/cancelou — NÃO ressuscita (replay = no-op).
 */
export type DepositResult =
  | { result: "depositado"; job_id: JobId }
  | { result: "duplicado"; job_id: JobId }
  | { result: "tombstoned"; job_id: JobId };

// ───────────────────────────────────────────────────────────────────────────
// cancelar
// ───────────────────────────────────────────────────────────────────────────

/**
 * Resultado do cancelamento compare-and-set:
 *  - cancelados : ids que estavam `pendente` (visíveis, fora de lease) e viraram
 *                 terminal nao_entregue + tombstone.
 *  - ignorados  : ids que NÃO casaram o WHERE (em_lease / já terminal) — a
 *                 decisão fica com o consumidor (ack/nack).
 */
export interface CancelResult {
  cancelled: JobId[];
  ignored: JobId[];
}

// ───────────────────────────────────────────────────────────────────────────
// reservarProximo (o primitivo PUXAR)
// ───────────────────────────────────────────────────────────────────────────

export interface ReservationReq {
  account_id: AccountId;
  /** Quem está puxando (o consumidor). Detém o lease das raias que serve. */
  owner: ChipId;
  /** Grupos que o chip cobre AGORA (membership × atribuição). */
  lanes: GroupId[];
  /** Visibility-timeout deste pull (lease do pedido). */
  lease_ttl_ms: number;
  /**
   * Se true (default), o pull tenta adquirir o lease das raias que o owner
   * ainda não detém. Se false, só serve raias cujo lease já é deste owner.
   */
  acquire_lease?: boolean;
  /** TTL do lease de raia ao adquiri-lo (default = lease_ttl_ms). */
  lane_lease_ttl_ms?: number;
  /**
   * Hook transacional rodado DENTRO da TX de reserva, APÓS marcar o pedido
   * `em_lease` e ANTES do commit. Recebe o `tx` Prisma e a `Reserva` montada.
   * O que ele gravar commita ATOMICAMENTE com a reserva (mesma transação
   * Postgres) — é o seam que funde reserva + despacho (débito de saldo + INSERT
   * despacho) e fecha o bug-door de double-send/double-count.
   *
   *  - Lançar uma exceção aborta a TX inteira → a reserva NÃO acontece e o erro
   *    propaga ao chamador.
   *  - Devolver `{ abortar: true }` faz um rollback LIMPO (sem erro): o pull não
   *    reserva nada, `reservarProximo` retorna `null` e a raia segue intacta
   *    (ex.: saldo zerou na corrida).
   */
  onReserve?: (
    tx: Prisma.TransactionClient,
    reservation: Reservation,
  ) => Promise<{ abort?: boolean } | void>;
}

export interface Reservation {
  /** Envelope completo (post opaco incluso). */
  job: Job;
  job_id: JobId;
  /** A raia de onde o pedido saiu. */
  group_id: GroupId;
  /** Token do lease deste pedido (p/ ack/nack — anti-ABA via epoch do pedido). */
  lease_id: string;
  lease_expires_at: Date;
  /**
   * Raias cujo lease ESTE owner detém após o pull (grupo + epoch do lease_raia
   * adquirido/renovado nesta reserva). O consumidor usa isto p/ alimentar o
   * heartbeat de lease de raia (renovarLeaseRaia exige o epoch exato) — SEM isto
   * o heartbeat fica inerte e a raia expira com o socket vivo (split-brain sob o
   * piso de cadência). Inclui a `grupo_id` deste pedido e quaisquer outras raias
   * detidas. Vazio só em filas que não fazem lease de raia.
   */
  held_lanes: ReadonlyArray<{ group: GroupId; epoch: number }>;
}

// ───────────────────────────────────────────────────────────────────────────
// lease de raia (consumo exclusivo) — MESMO lease que dá single-owner ao socket
// do transporte. Verdade durável em `lease_raia` (Postgres), não lock Redis.
// ───────────────────────────────────────────────────────────────────────────

export interface LaneLease {
  group_id: GroupId;
  account_id: AccountId;
  owner: ChipId;
  epoch: number;
  expires_at: Date;
}

// ───────────────────────────────────────────────────────────────────────────
// feedback (fila → producer)
// ───────────────────────────────────────────────────────────────────────────

export type Unsubscribe = () => void;
export type TerminalListener = (f: TerminalFeedback) => void;

// ───────────────────────────────────────────────────────────────────────────
// A superfície pública
// ───────────────────────────────────────────────────────────────────────────

export interface Queue {
  // depósito / cancelamento (producer → fila)
  deposit(envelope: Job): Promise<DepositResult>;
  cancel(account_id: AccountId, target: import("@divulga/contracts").Cancellation): Promise<CancelResult>;

  // consumo (chips → fila)
  reserveNext(req: ReservationReq): Promise<Reservation | null>;
  ack(account_id: AccountId, ack: import("@divulga/contracts").ChipAck): Promise<void>;
  nack(account_id: AccountId, nack: import("@divulga/contracts").ChipNack): Promise<void>;

  // ciclo do lease de raia (heartbeat / epoch / reaper)
  acquireLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    ttl_ms: number,
  ): Promise<LaneLease | null>;
  renewLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
    ttl_ms: number,
  ): Promise<boolean>;
  releaseLaneLease(
    account_id: AccountId,
    group_id: GroupId,
    owner: ChipId,
    epoch: number,
  ): Promise<void>;

  // manutenção (workers internos)
  reapStaleLeases(account_id: AccountId): Promise<GroupId[]>;
  /** Reapresenta pedidos cujo lease de pedido expirou (volta a elegivel). */
  reapStaleJobs(account_id: AccountId): Promise<JobId[]>;
  /** Promove aguardando_janela → elegivel respeitando espaçamento por rate_key. */
  tickGating(account_id: AccountId): Promise<JobId[]>;

  // feedback (fila → producer)
  onTerminal(cb: TerminalListener): Unsubscribe;
}
