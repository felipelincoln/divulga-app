// @divulga/domain — NOTIFICATIONS module. 05-specs §"Notificações".
//
// Durable, in-app record of the docs' "notify the user" events. Single table
// `notification` (enum NotificationType × NotificationSeverity). API:
//
//   emit()          — creates OR coalesces (ON CONFLICT DO UPDATE, counter++);
//                     dedup_key = hash(type × entity × per-type window);
//                     per-type relevance gate (group_discovered requires a job
//                     waiting without coverage).
//   resolve()       — auto-resolution by the opposite state (resolvedAt).
//   list()          — cursor-paginated, filterable by read.
//   countUnread()   — the bell badge.
//   markRead()/markAllRead().
//   onNotification()— hook for the SSE edge (apps/api, front phase).
//
// The root barrel (packages/domain/src/index.ts) will be wired later — this is
// the module's own index.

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
