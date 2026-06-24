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

// Store durável Postgres do echo-guard (chip_outbound_durable). Importa
// @divulga/db, então só os runners de produção que querem durabilidade real o
// usam — o núcleo testável segue no in-memory store acima.
export { prismaEchoStore } from "./echo-guard-prisma.js";
export type { PrismaOutboundStoreDeps } from "./echo-guard-prisma.js";

// Re-exporta a interface Transport de @divulga/contracts por conveniência.
export type {
  Transport,
  AuthStore,
  TransportConfig,
  // Port irmão p/ o roteador-de-convite (leituras de grupo via chip admin).
  LeitorGrupoTransport,
  GrupoMetadata,
  GrupoLeituraErro,
  GrupoLeituraErroResultado,
} from "@divulga/contracts";
