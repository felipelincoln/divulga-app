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

import type { Cancelamento, Transport } from "@divulga/contracts";
import type { ContaId, Fila } from "@divulga/queue";

import type { RegistryChips } from "./index.js";

/** Hooks VIVOS que a borda da api injeta no `reverter` do domínio. */
export interface RuntimeControles {
  /** Fila REAL — `cancelar(contaId, alvo)` faz o CAS pendente→nao_entregue + tombstone. */
  fila: {
    cancelar(
      contaId: string,
      alvo: Cancelamento,
    ): Promise<{ cancelados: string[]; ignorados: string[] }>;
  };
  /** Resolve o Transport VIVO do chip que despachou (registry da orquestração). */
  transportePorChip: (chipId: string) => Transport | null;
  /** IDs de todos os chips VIVOS no registry (p/ o botão "Atualizar" varrer). */
  todosOsChips: () => string[];
  /**
   * Botão "Atualizar": re-fetch + reconcilia + atualiza o estado VIVO do runner
   * do chip (raias + jidCache, não só o banco). `null` se o chip não está vivo.
   */
  ressincronizarChip: (
    chipId: string,
  ) => Promise<{ grupos: number; reaped: number } | null>;
}

// Registro por-conta no escopo do PROCESSO (all-in-one). Map p/ suportar mais de
// uma conta no mesmo processo no futuro; hoje single-workspace usa 1 entrada.
const REGISTRO = new Map<string, RuntimeControles>();

/**
 * Publica os handles vivos de uma conta. Chamado por `iniciarOrquestracao` ao
 * subir os loops (a Fila já existe; o registry do supervisor é exposto).
 */
export function publicarRuntimeControles(
  contaId: string,
  fila: Fila,
  registry: RegistryChips,
): void {
  REGISTRO.set(contaId, {
    // adapta a assinatura: o domínio passa contaId:string; a Fila exige ContaId.
    fila: {
      cancelar: (cid, alvo) => fila.cancelar(cid as ContaId, alvo),
    },
    transportePorChip: (chipId) => registry.transporteDe(chipId),
    todosOsChips: () => registry.todos().map((c) => c.chipId),
    ressincronizarChip: (chipId) =>
      registry.handle(chipId)?.ressincronizarMembership() ?? Promise.resolve(null),
  });
}

/** Remove o registro de uma conta (no desligamento da orquestração). */
export function limparRuntimeControles(contaId: string): void {
  REGISTRO.delete(contaId);
}

/**
 * Resolve os handles vivos de uma conta. `null` quando a orquestração não roda
 * NESTE processo (deploy split) — a borda cai p/ os stubs no-op (// WIRE-PROD).
 */
export function runtimeControlesDaConta(contaId: string): RuntimeControles | null {
  return REGISTRO.get(contaId) ?? null;
}
