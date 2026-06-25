// NOTIFICATIONS — TYPED catalog + coalescence windows. 05-specs §"Notificações".
//
// The 12 types come from the schema's `NotificationType` enum (source of truth).
// Each type carries:
//  - default severity (info|warning|error — NotificationSeverity enum);
//  - target entity type (for the UI deep-link);
//  - coalescence windowMs (PER-TYPE, not global): two events of the SAME
//    type+entity within the window COALESCE into a single row (counter++), instead
//    of becoming a duplicate. Short window for flapping alarms (chip blinking),
//    long window for informational notices;
//  - opposite (optional): the type whose emission AUTO-RESOLVES this one (the
//    contrary state). E.g. coverage reappearing resolves `group_discovered`. Where
//    the "opposite state" is not another notification but the recovery of the
//    entity itself (chip reconnected), `resolve()` is called directly by the
//    emitter of the good state.
//  - title/body: default texts (the edge can override them via payload).
//
// PERSISTENCE NOTE (no new column): the `notificacao` schema only has
// {tipo, severidade, titulo, corpo, payload, dedupKey, lida, criadoEm} + UNIQUE
// (conta, dedup_key). The logical fields the docs ask for — entityRef, counter,
// resolvedAt, updatedAt, window — live in the `payload` JSONB. Coalescence and
// auto-resolution manipulate that payload via ON CONFLICT DO UPDATE / UPDATE.

import type { NotificationType, NotificationSeverity } from "@divulga/db";

/** Target entity of the notification (UI deep-link). */
export type EntityType =
  | "chip"
  | "grupo"
  | "campaign"
  | "disparo"
  | "credential"
  | "invite_link"
  | "lote"
  | "template"
  | "conta";

export interface TypeSpec {
  severity: NotificationSeverity;
  entity: EntityType;
  /** Coalescence window in ms (per-type). */
  windowMs: number;
  /** Type whose emission auto-resolves this one (opposite state), if any. */
  opposite?: NotificationType;
  title: string;
  body: string;
}

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * CATALOG of the 12 types. Keyed by the Prisma enum — `satisfies` guarantees
 * exhaustive coverage: if the enum gains a type and the catalog doesn't, it
 * won't compile.
 */
export const CATALOG = {
  // Job waiting with no coverage: the group has no chip that can send.
  // Long coalescence (1 notice per hour) — doesn't flood on every queue attempt.
  group_discovered: {
    severity: "warning",
    entity: "grupo",
    windowMs: 1 * HOUR,
    title: "Grupo sem cobertura",
    body: "Há pedido aguardando, mas nenhum chip curado pode enviar neste grupo.",
  },

  // Chip dropped (loggedOut/forbidden/device_removed) — an alarm that can flap.
  // Short window: blinks become "1 (×N)". Auto-resolved on reconnect (resolve()).
  chip_dropped: {
    severity: "error",
    entity: "chip",
    windowMs: 5 * MIN,
    title: "Chip desconectado",
    body: "O número caiu. Reconecte lendo um novo QR.",
  },

  // Chip logged out/banned (terminal) — asks for a new QR.
  chip_logged_out: {
    severity: "error",
    entity: "chip",
    windowMs: 5 * MIN,
    title: "Chip deslogado",
    body: "O número foi deslogado/banido. Reconecte lendo um novo QR.",
  },

  // Consecutive-reconnect cap blown — chip parked.
  chip_parked: {
    severity: "error",
    entity: "chip",
    windowMs: 15 * MIN,
    title: "Chip estacionado",
    body: "Reconexões consecutivas demais. Reconecte manualmente.",
  },

  // An ACTIVE account key turned invalid in operation → campaign paused.
  shopee_keys_failed: {
    severity: "error",
    entity: "credential",
    windowMs: 15 * MIN,
    title: "Chaves Shopee falharam",
    body: "As chaves da conta ficaram inválidas. Reconecte para retomar a campanha.",
  },

  // Number dropped after calling send; the reaper closed it conservatively as
  // "delivered". Informational (anti-duplicate already applied). No auto-resolve.
  dispatch_uncertain: {
    severity: "warning",
    entity: "grupo",
    windowMs: 30 * MIN,
    title: "Despacho incerto",
    body: "Um envio pode ter saído sem confirmação. Fechado como entregue (sem reenvio).",
  },

  // Revert with out-of-window / non-actionable items (partial report).
  revert_partial: {
    severity: "warning",
    entity: "lote",
    windowMs: 1 * HOUR,
    title: "Reversão parcial",
    body: "Parte do lote não pôde ser revertida (fora da janela ou não acionável).",
  },

  // Shopee transient-failure exhausted the cap → resolution unavailable.
  resolution_unavailable: {
    severity: "warning",
    entity: "campaign",
    windowMs: 30 * MIN,
    title: "Resolução indisponível",
    body: "Não foi possível resolver o link Shopee. Reenfileire manualmente.",
  },

  // Central-key token-bucket/circuit-breaker near/open (global).
  quota_near: {
    severity: "warning",
    entity: "conta",
    windowMs: 30 * MIN,
    title: "Quota da chave central próxima",
    body: "A chave central Shopee está perto do limite. Envios podem desacelerar.",
  },

  // Membership rotted: the group lost its last chip with send permission.
  // Auto-resolved when a chip covers the group again (resolve()).
  group_without_admin_chip: {
    severity: "warning",
    entity: "grupo",
    windowMs: 1 * HOUR,
    title: "Grupo sem chip habilitado",
    body: "Nenhum chip curado participa mais deste grupo. Recure ou reatribua.",
  },

  // A template in use was removed — the campaign/blast that referenced it needs another.
  template_removed: {
    severity: "warning",
    entity: "template",
    windowMs: 1 * HOUR,
    title: "Template removido",
    body: "Um template em uso foi removido. Escolha outro para as próximas montagens.",
  },

  // Group deleted by the user with pending jobs in flight (draining).
  group_deleted_pending: {
    severity: "info",
    entity: "grupo",
    windowMs: 1 * HOUR,
    title: "Grupo excluído com pendências",
    body: "O grupo foi excluído, mas ainda há pedidos em voo sendo drenados.",
  },
} as const satisfies Record<NotificationType, TypeSpec>;

export type Type = keyof typeof CATALOG;
