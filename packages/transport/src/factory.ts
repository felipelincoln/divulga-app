// FACTORY — escolhe a implementação de Transport por env/param (DESIGN §3.1).
//
//   TRANSPORT=fake|baileys  (default fake em dev — 02-arquitetura.md)
//
// Nenhuma camada acima sabe qual impl roda (dependência num sentido só). O
// `leaseGuard` é o MESMO lease da fila (lease_raia / single-owner por número):
// o runner amarra a vida do socket ao lease; perdeu → destroy() imediato.

import type {
  Transport,
  TransportConfig,
  AuthStore,
  ChipId,
} from "@divulga/contracts";

import { FakeTransport, type FakeConfig } from "./fake.js";
import { BaileysTransport } from "./baileys.js";
import type { EchoGuard } from "./echo-guard.js";

export interface CriarTransporteDeps {
  /** Persistência de auth — cripto+PG ficam FORA do transporte. */
  authStore: AuthStore;
  /** jitter_min/max — recebido de fora, nunca inventado. */
  config: TransportConfig;
  /** "ainda sou dono do número?" — mesmo lease da fila. */
  leaseGuard: () => Promise<boolean>;
  /** O número que despacha. */
  chip_id: ChipId;
  /** Echo-guard durável — `registrar` é chamado no send. */
  echoGuard: EchoGuard;
  /** Qual impl forçar; default vem de TRANSPORT (env), fallback "fake". */
  kind?: "fake" | "baileys";
  /** Config de simulação — obrigatória quando kind=fake. */
  fakeConfig?: FakeConfig;
}

/** Transport com a etiqueta `kind` exposta (ambas as impls a carregam). */
export type TransporteEtiquetado = Transport & {
  readonly kind: "fake" | "baileys";
};

export function criarTransporte(
  deps: CriarTransporteDeps,
): TransporteEtiquetado {
  const kind = deps.kind ?? process.env.TRANSPORT ?? "fake";

  switch (kind) {
    case "baileys":
      return new BaileysTransport({
        authStore: deps.authStore,
        config: deps.config,
        leaseGuard: deps.leaseGuard,
        chip_id: deps.chip_id,
        echoGuard: deps.echoGuard,
      });

    case "fake": {
      if (!deps.fakeConfig) {
        throw new Error("criarTransporte(fake): fakeConfig é obrigatória");
      }
      return new FakeTransport({
        authStore: deps.authStore,
        config: deps.config,
        leaseGuard: deps.leaseGuard,
        chip_id: deps.chip_id,
        echoGuard: deps.echoGuard,
        fakeConfig: deps.fakeConfig,
      });
    }

    default:
      throw new Error(`TRANSPORT inválido: ${kind}`);
  }
}
