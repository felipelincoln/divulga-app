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
  FeedbackTerminal,
  Pedido,
  RegistroDespacho,
} from "@divulga/contracts";
import type { Prisma } from "@divulga/db";

// NOTA SOBRE BRANDS: @divulga/contracts expõe DOIS sabores de id branded — os
// tipos manuais exportados (IdPedido = string & {__brand}) e os Zod-inferidos
// que os OBJETOS realmente carregam (string & BRAND<...>, vindos dos schemas).
// Os objetos que fluem pela fila (Pedido, ChipAck, Cancelamento,
// FeedbackTerminal) usam o sabor ZOD. Para um único sabor consistente em toda a
// fila — e p/ que Reserva.id_pedido case com Pedido.id_pedido sem casts —
// derivamos os ids dos campos desses objetos (sem importar zod direto).
export type IdPedido = Pedido["id_pedido"];
export type ContaId = Pedido["conta_id"];
export type GrupoId = Pedido["grupo_id"];
export type ChipId = RegistroDespacho["chip_id"];

// ───────────────────────────────────────────────────────────────────────────
// depositar
// ───────────────────────────────────────────────────────────────────────────

/**
 * Resultado do depósito idempotente + tombstone-aware:
 *  - depositado : pedido novo gravado (nasce elegivel ou aguardando_janela).
 *  - duplicado  : já existia (replay at-least-once do relay → no-op).
 *  - tombstoned : id já terminalizou/cancelou — NÃO ressuscita (replay = no-op).
 */
export type DepositoResultado =
  | { resultado: "depositado"; id_pedido: IdPedido }
  | { resultado: "duplicado"; id_pedido: IdPedido }
  | { resultado: "tombstoned"; id_pedido: IdPedido };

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
export interface CancelResultado {
  cancelados: IdPedido[];
  ignorados: IdPedido[];
}

// ───────────────────────────────────────────────────────────────────────────
// reservarProximo (o primitivo PUXAR)
// ───────────────────────────────────────────────────────────────────────────

export interface ReservaReq {
  conta_id: ContaId;
  /** Quem está puxando (o consumidor). Detém o lease das raias que serve. */
  owner: ChipId;
  /** Grupos que o chip cobre AGORA (membership × atribuição). */
  raias: GrupoId[];
  /** Visibility-timeout deste pull (lease do pedido). */
  lease_ttl_ms: number;
  /**
   * Se true (default), o pull tenta adquirir o lease das raias que o owner
   * ainda não detém. Se false, só serve raias cujo lease já é deste owner.
   */
  adquirir_lease?: boolean;
  /** TTL do lease de raia ao adquiri-lo (default = lease_ttl_ms). */
  lease_raia_ttl_ms?: number;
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
  aoReservar?: (
    tx: Prisma.TransactionClient,
    reserva: Reserva,
  ) => Promise<{ abortar?: boolean } | void>;
}

export interface Reserva {
  /** Envelope completo (post opaco incluso). */
  pedido: Pedido;
  id_pedido: IdPedido;
  /** A raia de onde o pedido saiu. */
  grupo_id: GrupoId;
  /** Token do lease deste pedido (p/ ack/nack — anti-ABA via epoch do pedido). */
  lease_id: string;
  lease_expira_em: Date;
  /**
   * Raias cujo lease ESTE owner detém após o pull (grupo + epoch do lease_raia
   * adquirido/renovado nesta reserva). O consumidor usa isto p/ alimentar o
   * heartbeat de lease de raia (renovarLeaseRaia exige o epoch exato) — SEM isto
   * o heartbeat fica inerte e a raia expira com o socket vivo (split-brain sob o
   * piso de cadência). Inclui a `grupo_id` deste pedido e quaisquer outras raias
   * detidas. Vazio só em filas que não fazem lease de raia.
   */
  raias_detidas: ReadonlyArray<{ grupo: GrupoId; epoch: number }>;
}

// ───────────────────────────────────────────────────────────────────────────
// lease de raia (consumo exclusivo) — MESMO lease que dá single-owner ao socket
// do transporte. Verdade durável em `lease_raia` (Postgres), não lock Redis.
// ───────────────────────────────────────────────────────────────────────────

export interface LeaseRaia {
  grupo_id: GrupoId;
  conta_id: ContaId;
  owner: ChipId;
  epoch: number;
  expira_em: Date;
}

// ───────────────────────────────────────────────────────────────────────────
// feedback (fila → producer)
// ───────────────────────────────────────────────────────────────────────────

export type Unsubscribe = () => void;
export type TerminalListener = (f: FeedbackTerminal) => void;

// ───────────────────────────────────────────────────────────────────────────
// A superfície pública
// ───────────────────────────────────────────────────────────────────────────

export interface Fila {
  // depósito / cancelamento (producer → fila)
  depositar(envelope: Pedido): Promise<DepositoResultado>;
  cancelar(conta_id: ContaId, alvo: import("@divulga/contracts").Cancelamento): Promise<CancelResultado>;

  // consumo (chips → fila)
  reservarProximo(req: ReservaReq): Promise<Reserva | null>;
  ack(conta_id: ContaId, ack: import("@divulga/contracts").ChipAck): Promise<void>;
  nack(conta_id: ContaId, nack: import("@divulga/contracts").ChipNack): Promise<void>;

  // ciclo do lease de raia (heartbeat / epoch / reaper)
  adquirirLeaseRaia(
    conta_id: ContaId,
    grupo_id: GrupoId,
    owner: ChipId,
    ttl_ms: number,
  ): Promise<LeaseRaia | null>;
  renovarLeaseRaia(
    conta_id: ContaId,
    grupo_id: GrupoId,
    owner: ChipId,
    epoch: number,
    ttl_ms: number,
  ): Promise<boolean>;
  liberarLeaseRaia(
    conta_id: ContaId,
    grupo_id: GrupoId,
    owner: ChipId,
    epoch: number,
  ): Promise<void>;

  // manutenção (workers internos)
  reapStaleLeases(conta_id: ContaId): Promise<GrupoId[]>;
  /** Reapresenta pedidos cujo lease de pedido expirou (volta a elegivel). */
  reapStalePedidos(conta_id: ContaId): Promise<IdPedido[]>;
  /** Promove aguardando_janela → elegivel respeitando espaçamento por rate_key. */
  tickGating(conta_id: ContaId): Promise<IdPedido[]>;

  // feedback (fila → producer)
  onTerminal(cb: TerminalListener): Unsubscribe;
}
