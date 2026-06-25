// @divulga/transport — Transport interface (WhatsApp send) + REAL Baileys impl.
//
// The `Transport` contract (raw per-number hooks) is owned by @divulga/contracts;
// this package only IMPLEMENTS it (real BaileysTransport, REAL-ONLY) and exposes
// the `createTransport` factory that ALWAYS builds the real Baileys — no toggle,
// no fake. Ships with the durable echo-guard (chip_outbound_durable) that survives
// a restart.

export const PACKAGE_NAME = "@divulga/transport";

// Factory + deps.
export { createTransport } from "./factory.js";
export type {
  CreateTransportDeps,
  LabeledTransport,
} from "./factory.js";

// REAL implementation.
export { BaileysTransport } from "./baileys.js";
export type { BaileysTransportDeps } from "./baileys.js";

// Durable echo-guard + stores. The Postgres impl lives in "@divulga/transport/prisma"
// (subpath) so it doesn't drag @divulga/db onto whoever only uses the in-memory store.
export {
  createEchoGuard,
  InMemoryOutboundStore,
} from "./echo-guard.js";
export type { EchoGuard, OutboundStore } from "./echo-guard.js";

// Durable Postgres store for the echo-guard (chip_outbound_durable). Imports
// @divulga/db, so only the production runners that want real durability use it —
// the testable core stays on the in-memory store above.
export { prismaEchoStore } from "./echo-guard-prisma.js";
export type { PrismaOutboundStoreDeps } from "./echo-guard-prisma.js";

// Re-exports the Transport interface from @divulga/contracts for convenience.
export type {
  Transport,
  AuthStore,
  TransportConfig,
  // Sibling port for the invite-router (group reads via admin chip).
  GroupReaderTransport,
  GroupMetadata,
  GroupReadError,
  GroupReadErrorResult,
} from "@divulga/contracts";
