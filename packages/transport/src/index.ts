// @divulga/transport — interface Transport (envio WhatsApp) + FakeTransport.
//
// O contrato `Transport` (hooks crus por número) é dono de @divulga/contracts;
// este package só IMPLEMENTA (Fake completo agora; Baileys real na Fase 9) e
// expõe a factory `criarTransporte` selecionada por TRANSPORT=fake|baileys.
// Acompanha o echo-guard durável (chip_outbound_durable) que sobrevive a restart.

export const PACKAGE_NAME = "@divulga/transport";

// Factory + deps.
export { criarTransporte } from "./factory.js";
export type {
  CriarTransporteDeps,
  TransporteEtiquetado,
} from "./factory.js";

// Implementações.
export { FakeTransport } from "./fake.js";
export type {
  FakeConfig,
  FakeTransportDeps,
  ChamadaRegistrada,
} from "./fake.js";
export { BaileysTransport } from "./baileys.js";
export type { BaileysTransportDeps } from "./baileys.js";

// Echo-guard durável + stores. A impl Postgres mora em "@divulga/transport/prisma"
// (subpath) p/ não arrastar @divulga/db a quem só usa o Fake/in-memory.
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
