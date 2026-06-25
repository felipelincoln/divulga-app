// NOTIFICATIONS — extension point (hook) for the SSE/Realtime edge.
//
// The edge (apps/api, front phase) registers a callback that receives EVERY
// notification event (created / coalesced / resolved / marked-read). This is just
// the extension point — there is NO server here. The SSE edge subscribes via
// `onNotificacao` and relays to the client; the test subscribes to observe
// emissions without touching transport.
//
// Decoupled from any infra: a minimal, synchronous EventEmitter, no deps. Emission
// is best-effort (a callback that throws does not bring down `emitir`).

import type { NotificationSeverity, NotificationType } from "@divulga/db";

/** Why the notification is being announced. */
export type NotificationEventKind = "created" | "coalesced" | "resolved" | "lida";

export interface NotificationEvent {
  kind: NotificationEventKind;
  id: string;
  accountId: string;
  type: NotificationType;
  severity: NotificationSeverity;
  /** current counter (1 at creation, ++ on each coalescence). */
  counter: number;
  /** reference to the target entity (deep-link), if any. */
  entityRef?: string;
}

export type NotificationCallback = (e: NotificationEvent) => void;

/**
 * Minimal subscription hub. A default exported instance (`hub`) is used by the
 * module; tests/edges can create their own via `new NotificacaoHub()` and pass it
 * in the deps for isolation.
 */
export class NotificationHub {
  private readonly subs = new Set<NotificationCallback>();

  /** Subscribes; returns the unsubscribe function. */
  onNotification(cb: NotificationCallback): () => void {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  }

  /** Announces an event to all subscribers. Best-effort (does not propagate throws). */
  emit(e: NotificationEvent): void {
    for (const cb of this.subs) {
      try {
        cb(e);
      } catch {
        // a broken subscriber does not bring down the emission to the others.
      }
    }
  }

  /** Removes all subscribers (useful in test teardown). */
  cleanup(): void {
    this.subs.clear();
  }
}

/** Default hub of the process. */
export const hub = new NotificationHub();

/** Top-level sugar: subscribes to the default hub. */
export function onNotification(cb: NotificationCallback): () => void {
  return hub.onNotification(cb);
}
