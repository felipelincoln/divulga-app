// NOTIFICATIONS — narrow PORT for the emitters scattered across the domain.
//
// The ALREADY-BUILT modules (chips/sessao, reaper, controles/reverter, producers,
// shopee) need to EMIT/RESOLVE notifications as a SIDE EFFECT, without coupling to
// the heavy machinery of `emit()` (which pulls in db + RLS + raw SQL). Instead of
// injecting `NotificationsDeps` into each one, we inject this MINIMAL port, already
// bound to the account — a facade that the edge (apps/api / runner) fills with an
// adapter over `emit`/`resolve`.
//
// ADDITIVE CONTRACT: every emitter receives the port as an OPTIONAL dep and, in
// its absence, uses `NOTIF_NOOP` (does nothing). This keeps the current tests —
// which don't pass the port — green; the emitter only fires when the edge wires
// it. The integration phase wires `NotificationsPort` to the real module (see the
// module's index).

import type { NotificationType, NotificationSeverity } from "@divulga/db";

/** Emission input already WITHOUT accountId (the port is created bound to the account). */
export interface NotifyInput {
  type: NotificationType;
  /** Reference to the target entity (chipId/groupId/credential/account/batch...). */
  entityRef: string;
  severity?: NotificationSeverity;
  title?: string;
  body?: string;
  dedupKey?: string;
  payload?: Record<string, unknown>;
}

/** Auto-resolution input (opposite state) already WITHOUT accountId. */
export interface ResolveNotificationInput {
  type: NotificationType;
  entityRef: string;
  dedupKey?: string;
}

/**
 * Narrow port injected into the emitters. Best-effort: the real implementation
 * (at the edge) must NOT propagate throws, so as not to bring down the business
 * flow — emitting a notification is a side effect, never part of the critical path.
 */
export interface NotificationsPort {
  emit(e: NotifyInput): Promise<void>;
  resolve(e: ResolveNotificationInput): Promise<void>;
}

/** Null port: the default for every emitter. Does nothing (no edge wired). */
export const NOTIF_NOOP: NotificationsPort = {
  async emit() {
    /* no-op */
  },
  async resolve() {
    /* no-op */
  },
};
