// @divulga/transport — interface Transport (envio WhatsApp) + impl REAL Baileys.
//
// O contrato `Transport` (hooks crus por número) é dono de @divulga/contracts;
// este package só IMPLEMENTA (BaileysTransport real, REAL-ONLY) e expõe a factory
// `criarTransporte` que SEMPRE constrói o Baileys real — sem toggle, sem fake.
// Acompanha o echo-guard durável (chip_outbound_durable) que sobrevive a restart.

export const PACKAGE_NAME = "@divulga/transport";

// Factory + deps.
export { criarTransporte } from "./factory.js";
export type {
  CriarTransporteDeps,
  TransporteEtiquetado,
} from "./factory.js";

// Implementação REAL.
export { BaileysTransport } from "./baileys.js";
export type { BaileysTransportDeps } from "./baileys.js";

// Echo-guard durável + stores. A impl Postgres mora em "@divulga/transport/prisma"
// (subpath) p/ não arrastar @divulga/db a quem só usa o store in-memory.
export {
  criarEchoGuard,
  InMemoryOutboundStore,
} from "./echo-guard.js";
export type { EchoGuard, OutboundStore } from "./echo-guard.js";

// Re-exporta a interface Transport de @divulga/contracts por conveniência.
export type {
  Transport,
  AuthStore,
  TransportConfig,
} from "@divulga/contracts";
