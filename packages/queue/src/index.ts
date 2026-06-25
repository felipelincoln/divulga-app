// @divulga/queue — o substrato FILA: Postgres SELECT ... FOR UPDATE SKIP LOCKED.
//
// A fila é PASSIVA e PUXADA. Não empurra, não conhece chip/produto/campanha (o
// `post` viaja opaco dentro do Pedido). Verdade durável na tabela `pedido` +
// `pedido_tombstone` + `lease_raia` (Postgres, RLS por conta_id via withConta).
// Redis fica FORA do caminho da fila (reversão fundamentada do PLANO por BullMQ).
//
// API: criarFila({ db }) → Fila com depositar / cancelar / reservarProximo /
// ack / nack + ciclo de lease de raia + tickGating + reapers + onTerminal.

export const PACKAGE_NAME = "@divulga/queue";

export { createQueue, intervalReleased } from "./queue.js";
export type {
  Queue,
  DepositResult,
  CancelResult,
  ReservationReq,
  Reservation,
  LaneLease,
  TerminalListener,
  Unsubscribe,
  // Sabor de ids que os OBJETOS da fila (Pedido/Reserva) carregam — derivado dos
  // campos desses objetos (sabor Zod). Consumidores que tocam Reserva devem usar
  // ESTES aliases p/ casar sem casts (ver nota em types.ts).
  JobId,
  AccountId,
  GroupId,
  ChipId,
} from "./types.js";
