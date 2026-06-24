// FACTORY — constrói o Transport REAL (BaileysTransport). REAL-ONLY.
//
// Não há mais seleção por env nem ramificação fake: o produto SEMPRE usa o
// Baileys real. A factory existe só pra montar a impl a partir das deps (auth,
// config, lease, echo-guard) — nenhuma camada acima sabe da classe concreta
// (dependência num sentido só). O `leaseGuard` é o MESMO lease da fila
// (lease_raia / single-owner por número): o runner amarra a vida do socket ao
// lease; perdeu → destroy() imediato.

import type {
  TransportConfig,
  AuthStore,
  ChipId,
} from "@divulga/contracts";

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
}

/** Transport com a etiqueta `kind` exposta (sempre "baileys"). */
export type TransporteEtiquetado = BaileysTransport;

/** Constrói o Transport REAL (Baileys). Não há caminho fake. */
export function criarTransporte(
  deps: CriarTransporteDeps,
): TransporteEtiquetado {
  return new BaileysTransport({
    authStore: deps.authStore,
    config: deps.config,
    leaseGuard: deps.leaseGuard,
    chip_id: deps.chip_id,
    echoGuard: deps.echoGuard,
  });
}
