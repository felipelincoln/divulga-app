// CONTROLES — PONTE de RUNTIME entre a borda da api (routers de controle) e os
// handles VIVOS da orquestração (Fila real + registry de chips). controles.md.
//
// O REVERTER do domínio precisa de 2 efeitos VIVOS que só existem no processo
// dos workers: `fila.cancelar` (cancela pendentes de verdade) e `transportePorChip`
// (resolve o socket Baileys do número que despachou, p/ o revoke). No deploy
// ALL-IN-ONE (dev.ts: api + workers no MESMO processo) os dois compartilham heap,
// então a api alcança esses handles por este registro de processo.
//
// `iniciarOrquestracao` PUBLICA aqui o `{ fila, registry }` da conta ao subir; a
// borda da api LÊ por `runtimeControlesDaConta(contaId)`. Em deploy SPLIT (api e
// workers em processos separados) o registro fica VAZIO no processo da api e o
// reverter cai p/ os stubs no-op (// WIRE-PROD: revoke cross-process por Redis/RPC).

import type { Cancellation, Transport } from "@divulga/contracts";
import type { AccountId, Queue } from "@divulga/queue";

import type { ChipsRegistry } from "./index.js";

/** Hooks VIVOS que a borda da api injeta no `reverter` do domínio. */
export interface RuntimeControls {
  /** Fila REAL — `cancelar(contaId, alvo)` faz o CAS pendente→nao_entregue + tombstone. */
  queue: {
    cancel(
      accountId: string,
      target: Cancellation,
    ): Promise<{ cancelled: string[]; ignored: string[] }>;
  };
  /** Resolve o Transport VIVO do chip que despachou (registry da orquestração). */
  transportByChip: (chipId: string) => Transport | null;
  /** IDs de todos os chips VIVOS no registry (p/ o botão "Atualizar" varrer). */
  allChips: () => string[];
  /**
   * Botão "Atualizar": re-fetch + reconcilia + atualiza o estado VIVO do runner
   * do chip (raias + jidCache, não só o banco). `null` se o chip não está vivo.
   */
  resyncChip: (
    chipId: string,
  ) => Promise<{ groups: number; reaped: number } | null>;
}

// Registro por-conta no escopo do PROCESSO (all-in-one). Map p/ suportar mais de
// uma conta no mesmo processo no futuro; hoje single-workspace usa 1 entrada.
const REGISTRY = new Map<string, RuntimeControls>();

/**
 * Publica os handles vivos de uma conta. Chamado por `iniciarOrquestracao` ao
 * subir os loops (a Fila já existe; o registry do supervisor é exposto).
 */
export function publishRuntimeControls(
  accountId: string,
  queue: Queue,
  registry: ChipsRegistry,
): void {
  REGISTRY.set(accountId, {
    // adapta a assinatura: o domínio passa contaId:string; a Fila exige ContaId.
    queue: {
      cancel: (accountId, target) => queue.cancel(accountId as AccountId, target),
    },
    transportByChip: (chipId) => registry.transportOf(chipId),
    allChips: () => registry.all().map((c) => c.chipId),
    resyncChip: (chipId) =>
      registry.handle(chipId)?.resyncMembership() ?? Promise.resolve(null),
  });
}

/** Remove o registro de uma conta (no desligamento da orquestração). */
export function clearRuntimeControls(accountId: string): void {
  REGISTRY.delete(accountId);
}

/**
 * Resolve os handles vivos de uma conta. `null` quando a orquestração não roda
 * NESTE processo (deploy split) — a borda cai p/ os stubs no-op (// WIRE-PROD).
 */
export function controlsRuntimeForAccount(accountId: string): RuntimeControls | null {
  return REGISTRY.get(accountId) ?? null;
}
