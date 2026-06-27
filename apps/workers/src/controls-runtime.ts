// CONTROLS — RUNTIME BRIDGE between the api edge (control routers) and the LIVE
// orchestration handles (real Queue + chip registry). controles.md.
//
// The domain REVERT needs 2 LIVE effects that only exist in the workers process:
// `queue.cancel` (truly cancels pending) and `transportByChip` (resolves the
// Baileys socket of the number that dispatched, for the revoke). In the
// ALL-IN-ONE deploy (dev.ts: api + workers in the SAME process) the two share a
// heap, so the api reaches these handles via this process registry.
//
// `startOrchestration` PUBLISHES the account's `{ queue, registry }` here on
// startup; the api edge READS via `controlsRuntimeForAccount(accountId)`. In a
// SPLIT deploy (api and workers in separate processes) the registry is EMPTY in
// the api process and revert falls back to the no-op stubs (// WIRE-PROD:
// cross-process revoke via a shared channel/RPC).

import type { Cancellation, Transport } from "@divulga/contracts";
import type { AccountId, Queue } from "@divulga/queue";

import type { ChipsRegistry } from "./index.js";

/** LIVE hooks the api edge injects into the domain's `revert`. */
export interface RuntimeControls {
  /** REAL Queue — `cancel(accountId, target)` does the pending→not_delivered CAS + tombstone. */
  queue: {
    cancel(
      accountId: string,
      target: Cancellation,
    ): Promise<{ cancelled: string[]; ignored: string[] }>;
  };
  /** Resolves the LIVE Transport of the chip that dispatched (orchestration registry). */
  transportByChip: (chipId: string) => Transport | null;
  /** IDs of all LIVE chips in the registry (for the "Refresh" button to sweep). */
  allChips: () => string[];
  /**
   * IDs of the LIVE chips whose session is currently OPEN (operable) — i.e. a
   * connected socket able to serve on-demand reads (e.g. the group photo). Subset
   * of `allChips`; empty when nothing is connected.
   */
  connectedChips: () => string[];
  /**
   * "Refresh" button: re-fetch + reconcile + update the chip runner's LIVE state
   * (lanes + jidCache, not just the database). `null` if the chip is not alive.
   */
  resyncChip: (
    chipId: string,
  ) => Promise<{ groups: number; reaped: number } | null>;
}

// Per-account registry at PROCESS scope (all-in-one). Map to support more than
// one account in the same process in the future; today single-workspace uses 1
// entry.
const REGISTRY = new Map<string, RuntimeControls>();

/**
 * Publishes an account's live handles. Called by `startOrchestration` when
 * bringing up the loops (the Queue already exists; the supervisor's registry is
 * exposed).
 */
export function publishRuntimeControls(
  accountId: string,
  queue: Queue,
  registry: ChipsRegistry,
): void {
  REGISTRY.set(accountId, {
    // adapts the signature: the domain passes accountId:string; the Queue requires AccountId.
    queue: {
      cancel: (accountId, target) => queue.cancel(accountId as AccountId, target),
    },
    transportByChip: (chipId) => registry.transportOf(chipId),
    allChips: () => registry.all().map((c) => c.chipId),
    connectedChips: () =>
      registry
        .all()
        .filter((c) => c.handle.session.operable())
        .map((c) => c.chipId),
    resyncChip: (chipId) =>
      registry.handle(chipId)?.resyncMembership() ?? Promise.resolve(null),
  });
}

/** Removes an account's registry entry (on orchestration shutdown). */
export function clearRuntimeControls(accountId: string): void {
  REGISTRY.delete(accountId);
}

/**
 * Resolves an account's live handles. `null` when the orchestration does not run
 * IN THIS process (split deploy) — the edge falls back to the no-op stubs
 * (// WIRE-PROD).
 */
export function controlsRuntimeForAccount(accountId: string): RuntimeControls | null {
  return REGISTRY.get(accountId) ?? null;
}
