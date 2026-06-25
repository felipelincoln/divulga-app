// @divulga/domain — módulo NOTIFICAÇÕES. 05-specs §"Notificações".
//
// Registro durável e in-app dos "avisa o usuário" dos docs. Tabela única
// `notificacao` (enum NotificacaoTipo × NotificacaoSeveridade). API:
//
//   emitir()          — cria OU coalesce (ON CONFLICT DO UPDATE, contador++);
//                       dedup_key = hash(tipo × entidade × janela-por-tipo);
//                       gate de relevância por tipo (grupo_descoberto exige
//                       pedido esperando sem cobertura).
//   resolver()        — auto-resolução pelo estado oposto (resolvidoEm).
//   listar()          — paginado por cursor, filtrável por lida.
//   contarNaoLidas()  — badge do sino.
//   marcarLida()/marcarTodasLidas().
//   onNotificacao()   — hook p/ a borda SSE (apps/api, fase front).
//
// O barrel raiz (packages/domain/src/index.ts) será fiado depois — este é o
// index próprio do módulo.

export {
  emit,
  resolve,
  list,
  countUnread,
  markRead,
  markAllRead,
  defaultDedupKey,
} from "./notifications.js";
export type {
  NotificationsDeps,
  EmitInput,
  EmitResult,
  ResolveInput,
  ListInput,
  ListResult,
  NotificationView,
} from "./notifications.js";

export { CATALOG } from "./types.js";
export type { TypeSpec, Type, EntityType } from "./types.js";

export { hub, onNotification, NotificationHub } from "./hook.js";
export type {
  NotificationCallback,
  NotificationEvent,
  NotificationEventKind,
} from "./hook.js";

export { NOTIF_NOOP } from "./port.js";
export type {
  NotificationsPort,
  NotifyInput,
  ResolveNotificationInput,
} from "./port.js";
