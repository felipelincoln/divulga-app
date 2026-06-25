// NOTIFICAÇÕES — ponto de extensão (hook) p/ a borda SSE/Realtime.
//
// A borda (apps/api, fase front) registra um callback que recebe CADA evento de
// notificação (criada / coalescida / resolvida / marcada-lida). Isso é só o ponto
// de extensão — NÃO há servidor aqui. A borda SSE assina via `onNotificacao` e
// repassa pro cliente; o teste assina pra observar emissões sem tocar transporte.
//
// Desacoplado de qualquer infra: um EventEmitter mínimo, síncrono, sem deps. A
// emissão é best-effort (callback que lança não derruba o `emitir`).

import type { NotificationSeverity, NotificationType } from "@divulga/db";

/** Por que a notificação está sendo anunciada. */
export type NotificationEventKind = "criada" | "coalescida" | "resolvida" | "lida";

export interface NotificationEvent {
  kind: NotificationEventKind;
  id: string;
  accountId: string;
  type: NotificationType;
  severity: NotificationSeverity;
  /** contador atual (1 na criação, ++ a cada coalescência). */
  counter: number;
  /** referência da entidade-alvo (deep-link), se houver. */
  entityRef?: string;
}

export type NotificationCallback = (e: NotificationEvent) => void;

/**
 * Hub de assinatura mínimo. Uma instância default exportada (`hub`) é usada pelo
 * módulo; testes/bordas podem criar a sua via `new NotificacaoHub()` e passar nas
 * deps p/ isolamento.
 */
export class NotificationHub {
  private readonly subs = new Set<NotificationCallback>();

  /** Assina; devolve a função de cancelamento. */
  onNotification(cb: NotificationCallback): () => void {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  }

  /** Anuncia um evento a todos os assinantes. Best-effort (não propaga throw). */
  emit(e: NotificationEvent): void {
    for (const cb of this.subs) {
      try {
        cb(e);
      } catch {
        // assinante quebrado não derruba a emissão dos demais.
      }
    }
  }

  /** Remove todos os assinantes (útil em teardown de teste). */
  cleanup(): void {
    this.subs.clear();
  }
}

/** Hub default do processo. */
export const hub = new NotificationHub();

/** Açúcar de topo: assina no hub default. */
export function onNotification(cb: NotificationCallback): () => void {
  return hub.onNotification(cb);
}
