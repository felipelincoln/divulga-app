-- Remove the Notificações + Métricas (commission) features entirely (no trace).
-- Tables first (they reference the enum types), then the types.
DROP TABLE IF EXISTS "notification";
DROP TABLE IF EXISTS "commission";
DROP TABLE IF EXISTS "off_platform_commission";

DROP TYPE IF EXISTS "NotificationType";
DROP TYPE IF EXISTS "NotificationSeverity";
DROP TYPE IF EXISTS "CommissionState";
