-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "LifecycleState" AS ENUM ('active', 'disabled', 'archived');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('active', 'suspended');

-- CreateEnum
CREATE TYPE "SessionState" AS ENUM ('disconnected', 'qr_pending', 'open', 'logged_out', 'parked');

-- CreateEnum
CREATE TYPE "RampState" AS ENUM ('warming', 'warmed');

-- CreateEnum
CREATE TYPE "GroupMembership" AS ENUM ('discovered', 'active', 'left', 'full', 'curated', 'ineligible');

-- CreateEnum
CREATE TYPE "CampaignSource" AS ENUM ('entry_group', 'paste');

-- CreateEnum
CREATE TYPE "PreviewImage" AS ENUM ('original', 'landscape');

-- CreateEnum
CREATE TYPE "PreviewMode" AS ENUM ('card', 'media');

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('draft', 'active', 'paused', 'archived');

-- CreateEnum
CREATE TYPE "LinkStatus" AS ENUM ('received', 'not_blasted', 'completed', 'partial', 'in_progress');

-- CreateEnum
CREATE TYPE "ReactionApplied" AS ENUM ('hourglass', 'check', 'warn', 'x');

-- CreateEnum
CREATE TYPE "ResolutionOutcome" AS ENUM ('resolved', 'invalid_definitive', 'transient_failure');

-- CreateEnum
CREATE TYPE "ShopeeKeyState" AS ENUM ('active', 'invalid', 'revoked', 'no_access');

-- CreateEnum
CREATE TYPE "CouponType" AS ENUM ('fixed_reais', 'percentage');

-- CreateEnum
CREATE TYPE "CouponStatus" AS ENUM ('active', 'inactive');

-- CreateEnum
CREATE TYPE "Source" AS ENUM ('campaign', 'quick_blast');

-- CreateEnum
CREATE TYPE "JobState" AS ENUM ('pending', 'cancelled', 'delivered', 'not_delivered');

-- CreateEnum
CREATE TYPE "JobSubState" AS ENUM ('awaiting_window', 'awaiting_coverage', 'eligible', 'on_lease');

-- CreateEnum
CREATE TYPE "BlastStatus" AS ENUM ('sending', 'completed', 'partial', 'failed');

-- CreateEnum
CREATE TYPE "CooldownReservationState" AS ENUM ('attempt', 'definitive', 'released');

-- CreateEnum
CREATE TYPE "ClickType" AS ENUM ('product', 'acquisition');

-- CreateEnum
CREATE TYPE "CommissionState" AS ENUM ('live', 'validated', 'cancelled');

-- CreateEnum
CREATE TYPE "ReceiptCoverage" AS ENUM ('normal', 'low');

-- CreateEnum
CREATE TYPE "InviteCriterion" AS ENUM ('least_full');

-- CreateEnum
CREATE TYPE "NotificationSeverity" AS ENUM ('info', 'warning', 'error');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('group_discovered', 'chip_dropped', 'chip_logged_out', 'chip_parked', 'shopee_keys_failed', 'dispatch_uncertain', 'revert_partial', 'resolution_unavailable', 'quota_near', 'group_without_admin_chip', 'template_removed', 'group_deleted_pending');

-- CreateEnum
CREATE TYPE "MemberAction" AS ENUM ('joined', 'left');

-- CreateTable
CREATE TABLE "account" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    "metric_salt" TEXT NOT NULL DEFAULT '',
    "cooldown_duracao_ms" INTEGER NOT NULL DEFAULT 43200000,
    "active_chips_window" JSONB NOT NULL DEFAULT '{"hour_start": 0, "hour_end": 24}',
    "entry_group_jid" TEXT,
    "status" "AccountStatus" NOT NULL DEFAULT 'active',
    "cota_diaria" INTEGER,
    "teto_conta" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chip" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "phone" TEXT,
    "state" "LifecycleState" NOT NULL DEFAULT 'active',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "daily_limit" INTEGER NOT NULL DEFAULT 200,
    "jitter_min_ms" INTEGER NOT NULL DEFAULT 1000,
    "jitter_max_ms" INTEGER NOT NULL DEFAULT 5000,
    "warmup_on" BOOLEAN NOT NULL DEFAULT false,
    "ramp_state" "RampState" NOT NULL DEFAULT 'warmed',
    "ramp_start" TIMESTAMP(3),
    "effective_limit_today" INTEGER NOT NULL DEFAULT 200,
    "session_state" "SessionState" NOT NULL DEFAULT 'disconnected',
    "proxy_ref" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chip_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chip_auth" (
    "chip_id" TEXT NOT NULL,
    "encrypted_blob" BYTEA NOT NULL,
    "key_id" TEXT NOT NULL,
    "iv" BYTEA NOT NULL,
    "tag" BYTEA NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chip_auth_pkey" PRIMARY KEY ("chip_id")
);

-- CreateTable
CREATE TABLE "chip_outbound_durable" (
    "chip_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chip_outbound_durable_pkey" PRIMARY KEY ("chip_id","message_id")
);

-- CreateTable
CREATE TABLE "group" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "jid" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "membership" "GroupMembership" NOT NULL DEFAULT 'discovered',
    "state" "LifecycleState" NOT NULL DEFAULT 'active',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "members_count" INTEGER,
    "members_count_read_at" TIMESTAMP(3),
    "preferred_chip_id" TEXT,
    "avg_daily_volume" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "group_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chip_group" (
    "chip_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "can_send" BOOLEAN NOT NULL DEFAULT true,
    "is_admin" BOOLEAN NOT NULL DEFAULT false,
    "participates" BOOLEAN NOT NULL DEFAULT false,
    "falhas_membership" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chip_group_pkey" PRIMARY KEY ("chip_id","group_id")
);

-- CreateTable
CREATE TABLE "group_assignment" (
    "group_id" TEXT NOT NULL,
    "preferred_chip_id" TEXT,
    "fallback_chip_id" TEXT,
    "recalculado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "group_assignment_pkey" PRIMARY KEY ("group_id")
);

-- CreateTable
CREATE TABLE "campaign" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "template_id" TEXT,
    "coupon_id" TEXT,
    "coupon_snapshot" JSONB,
    "source" "CampaignSource" NOT NULL DEFAULT 'entry_group',
    "source_config" JSONB,
    "converter_afiliado" BOOLEAN NOT NULL DEFAULT false,
    "cooldown_duracao_override_ms" INTEGER,
    "window" JSONB,
    "week_days" INTEGER[],
    "intervalo_ms" INTEGER,
    "preview_titulo" BOOLEAN NOT NULL DEFAULT true,
    "preview_descricao" BOOLEAN NOT NULL DEFAULT true,
    "preview_imagem" "PreviewImage" NOT NULL DEFAULT 'original',
    "preview_cor_fundo" TEXT NOT NULL DEFAULT '#ffffff',
    "preview_modo" "PreviewMode" NOT NULL DEFAULT 'card',
    "status" "CampaignStatus" NOT NULL DEFAULT 'draft',
    "state" "LifecycleState" NOT NULL DEFAULT 'active',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_group" (
    "campaign_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_group_pkey" PRIMARY KEY ("campaign_id","group_id")
);

-- CreateTable
CREATE TABLE "campaign_link_status" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "key" JSONB NOT NULL,
    "raw_link" TEXT NOT NULL,
    "canonical_product_id" TEXT,
    "status" "LinkStatus" NOT NULL DEFAULT 'received',
    "reason" TEXT,
    "expected_groups" INTEGER NOT NULL DEFAULT 0,
    "terminal_groups" INTEGER NOT NULL DEFAULT 0,
    "delivered_groups" INTEGER NOT NULL DEFAULT 0,
    "cooldown_cycle" BIGINT,
    "applied_reaction" "ReactionApplied" NOT NULL DEFAULT 'hourglass',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campaign_link_status_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "canonical_product" (
    "id" TEXT NOT NULL,
    "shop_id" BIGINT NOT NULL,
    "item_id" BIGINT NOT NULL,
    "name" TEXT,
    "preco_min" DECIMAL(12,2),
    "imagem_url" TEXT,
    "commission_rate" DECIMAL(12,4),
    "shop_name" TEXT,
    "degraded" BOOLEAN NOT NULL DEFAULT false,
    "resolvido_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ttl" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "canonical_product_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_thumbnail" (
    "canonical_product_id" TEXT NOT NULL,
    "jpeg_blob" BYTEA,
    "storage_ref" TEXT,
    "bytes" INTEGER,
    "dims" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_thumbnail_pkey" PRIMARY KEY ("canonical_product_id")
);

-- CreateTable
CREATE TABLE "resolution_cache" (
    "account_id" TEXT NOT NULL,
    "link_cru_hash" TEXT NOT NULL,
    "canonical_product_id" TEXT,
    "outcome" "ResolutionOutcome" NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "resolution_cache_pkey" PRIMARY KEY ("account_id","link_cru_hash")
);

-- CreateTable
CREATE TABLE "account_shopee_key" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "app_secret_ref" TEXT NOT NULL,
    "state" "ShopeeKeyState" NOT NULL DEFAULT 'no_access',
    "health_check_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_shopee_key_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subid_map" (
    "account_id" TEXT NOT NULL,
    "subid2" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subid_map_pkey" PRIMARY KEY ("account_id","subid2")
);

-- CreateTable
CREATE TABLE "subid_campaign_map" (
    "account_id" TEXT NOT NULL,
    "subid1" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subid_campaign_map_pkey" PRIMARY KEY ("account_id","subid1")
);

-- CreateTable
CREATE TABLE "affiliate_link_cache" (
    "account_id" TEXT NOT NULL,
    "canonical_product_id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "short_link" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "affiliate_link_cache_pkey" PRIMARY KEY ("account_id","canonical_product_id","campaign_id","group_id")
);

-- CreateTable
CREATE TABLE "template" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "validated" BOOLEAN NOT NULL DEFAULT false,
    "state" "LifecycleState" NOT NULL DEFAULT 'active',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "template_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "variable" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "state" "LifecycleState" NOT NULL DEFAULT 'active',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "variable_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "variable_value" (
    "id" TEXT NOT NULL,
    "variable_id" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "variable_value_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coupon" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "type" "CouponType" NOT NULL,
    "value" DECIMAL(12,2) NOT NULL,
    "discount_cap" DECIMAL(12,2),
    "code" TEXT NOT NULL,
    "shop_id_restricao" BIGINT,
    "minimo_compra" DECIMAL(12,2),
    "valid_from" TIMESTAMP(3),
    "valid_until" TIMESTAMP(3),
    "status" "CouponStatus" NOT NULL DEFAULT 'active',
    "state" "LifecycleState" NOT NULL DEFAULT 'active',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "coupon_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job" (
    "job_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "source" "Source" NOT NULL,
    "batch_id" TEXT NOT NULL,
    "rate_key" TEXT NOT NULL,
    "post" JSONB NOT NULL,
    "template_version" INTEGER,
    "blast_policy" JSONB,
    "state" "JobState" NOT NULL DEFAULT 'pending',
    "sub_state" "JobSubState",
    "available_at" TIMESTAMP(3),
    "deposited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "terminal_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "job_pkey" PRIMARY KEY ("job_id")
);

-- CreateTable
CREATE TABLE "rate_key_release" (
    "account_id" TEXT NOT NULL,
    "rate_key" TEXT NOT NULL,
    "last_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rate_key_release_pkey" PRIMARY KEY ("account_id","rate_key")
);

-- CreateTable
CREATE TABLE "job_tombstone" (
    "job_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "final_state" "JobState" NOT NULL,
    "terminalized_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "job_tombstone_pkey" PRIMARY KEY ("job_id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "delivered_to_queue" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "blast" (
    "blast_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "aggregate_status" "BlastStatus" NOT NULL DEFAULT 'sending',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "blast_pkey" PRIMARY KEY ("blast_id")
);

-- CreateTable
CREATE TABLE "blast_group" (
    "blast_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,

    CONSTRAINT "blast_group_pkey" PRIMARY KEY ("blast_id","group_id")
);

-- CreateTable
CREATE TABLE "reservation_cooldown" (
    "account_id" TEXT NOT NULL,
    "canonical_product_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "cooldown_cycle" BIGINT NOT NULL,
    "forced_seq" TEXT NOT NULL DEFAULT '',
    "job_id" TEXT NOT NULL,
    "state" "CooldownReservationState" NOT NULL DEFAULT 'attempt',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reservation_cooldown_pkey" PRIMARY KEY ("account_id","canonical_product_id","group_id","cooldown_cycle","forced_seq")
);

-- CreateTable
CREATE TABLE "dispatch" (
    "job_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "chip_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "send_called" BOOLEAN NOT NULL DEFAULT false,
    "ack_received" BOOLEAN NOT NULL DEFAULT false,
    "dispatched_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dispatch_pkey" PRIMARY KEY ("job_id")
);

-- CreateTable
CREATE TABLE "daily_balance" (
    "chip_id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "account_id" TEXT NOT NULL,
    "consumed" INTEGER NOT NULL DEFAULT 0,
    "effective_limit" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "daily_balance_pkey" PRIMARY KEY ("chip_id","day")
);

-- CreateTable
CREATE TABLE "lane_lease" (
    "group_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "chip_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "epoch" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lane_lease_pkey" PRIMARY KEY ("group_id")
);

-- CreateTable
CREATE TABLE "redirect_wrapper" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "canonical_product_id" TEXT NOT NULL DEFAULT '',
    "destination" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "redirect_wrapper_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "click_event" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" "ClickType" NOT NULL,

    CONSTRAINT "click_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission" (
    "conversion_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "receita_ao_vivo" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "receita_validada" DECIMAL(12,2),
    "state" "CommissionState" NOT NULL DEFAULT 'live',
    "window_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "commission_pkey" PRIMARY KEY ("conversion_id")
);

-- CreateTable
CREATE TABLE "off_platform_commission" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "window_start" TIMESTAMP(3) NOT NULL,
    "window_end" TIMESTAMP(3) NOT NULL,
    "total_validated_report" DECIMAL(12,2) NOT NULL,
    "attributed_ours" DECIMAL(12,2) NOT NULL,
    "rest_outside" DECIMAL(12,2) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "off_platform_commission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "read_receipt" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "user_hash" TEXT NOT NULL,
    "delivered_at" TIMESTAMP(3),
    "read_at" TIMESTAMP(3),
    "coverage" "ReceiptCoverage" NOT NULL DEFAULT 'normal',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "read_receipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "group_member" (
    "account_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "user_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "group_member_pkey" PRIMARY KEY ("group_id","user_hash")
);

-- CreateTable
CREATE TABLE "member_event" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "user_hash" TEXT NOT NULL,
    "action" "MemberAction" NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "member_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invite_link" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "criterion" "InviteCriterion" NOT NULL DEFAULT 'least_full',
    "source_label" TEXT,
    "state" "LifecycleState" NOT NULL DEFAULT 'active',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invite_link_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invite_link_group" (
    "invite_link_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "estimated_space" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "invite_link_group_pkey" PRIMARY KEY ("invite_link_id","group_id")
);

-- CreateTable
CREATE TABLE "group_invite_cache" (
    "group_id" TEXT NOT NULL,
    "invite_code" TEXT NOT NULL,
    "read_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "valid" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "group_invite_cache_pkey" PRIMARY KEY ("group_id")
);

-- CreateTable
CREATE TABLE "invite_click_event" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "invite_link_id" TEXT NOT NULL,
    "source_label" TEXT,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "routed_to_group_id" TEXT,
    "no_eligible_group" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "invite_click_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "type" "NotificationType" NOT NULL,
    "severity" "NotificationSeverity" NOT NULL DEFAULT 'info',
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "payload" JSONB,
    "dedup_key" TEXT,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "force_action" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "raw_link" TEXT NOT NULL,
    "canonical_product_id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "forced_seq" TEXT NOT NULL,
    "who" TEXT NOT NULL,
    "when" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "force_action_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "revert_batch" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "report" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "revert_batch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ingestion_dedup" (
    "account_id" TEXT NOT NULL,
    "entry_group_jid" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "winner_key" JSONB NOT NULL,
    "delivered_campaign" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ingestion_dedup_pkey" PRIMARY KEY ("account_id","entry_group_jid","message_id")
);

-- CreateIndex
CREATE INDEX "chip_account_id_state_idx" ON "chip"("account_id", "state");

-- CreateIndex
CREATE INDEX "chip_account_id_session_state_idx" ON "chip"("account_id", "session_state");

-- CreateIndex
CREATE INDEX "chip_outbound_durable_account_id_message_id_idx" ON "chip_outbound_durable"("account_id", "message_id");

-- CreateIndex
CREATE INDEX "group_account_id_state_idx" ON "group"("account_id", "state");

-- CreateIndex
CREATE INDEX "group_account_id_membership_idx" ON "group"("account_id", "membership");

-- CreateIndex
CREATE INDEX "group_account_id_preferred_chip_id_idx" ON "group"("account_id", "preferred_chip_id");

-- CreateIndex
CREATE UNIQUE INDEX "group_account_id_jid_key" ON "group"("account_id", "jid");

-- CreateIndex
CREATE INDEX "chip_group_account_id_idx" ON "chip_group"("account_id");

-- CreateIndex
CREATE INDEX "chip_group_group_id_idx" ON "chip_group"("group_id");

-- CreateIndex
CREATE INDEX "campaign_account_id_status_idx" ON "campaign"("account_id", "status");

-- CreateIndex
CREATE INDEX "campaign_account_id_state_idx" ON "campaign"("account_id", "state");

-- CreateIndex
CREATE INDEX "campaign_group_group_id_idx" ON "campaign_group"("group_id");

-- CreateIndex
CREATE INDEX "campaign_link_status_account_id_campaign_id_idx" ON "campaign_link_status"("account_id", "campaign_id");

-- CreateIndex
CREATE INDEX "campaign_link_status_campaign_id_message_id_idx" ON "campaign_link_status"("campaign_id", "message_id");

-- CreateIndex
CREATE INDEX "campaign_link_status_campaign_id_canonical_product_id_coold_idx" ON "campaign_link_status"("campaign_id", "canonical_product_id", "cooldown_cycle");

-- CreateIndex
CREATE UNIQUE INDEX "canonical_product_shop_id_item_id_key" ON "canonical_product"("shop_id", "item_id");

-- CreateIndex
CREATE INDEX "account_shopee_key_account_id_idx" ON "account_shopee_key"("account_id");

-- CreateIndex
CREATE INDEX "subid_map_group_id_idx" ON "subid_map"("group_id");

-- CreateIndex
CREATE INDEX "subid_campaign_map_campaign_id_idx" ON "subid_campaign_map"("campaign_id");

-- CreateIndex
CREATE INDEX "template_account_id_state_idx" ON "template"("account_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "variable_account_id_slug_key" ON "variable"("account_id", "slug");

-- CreateIndex
CREATE INDEX "variable_value_variable_id_idx" ON "variable_value"("variable_id");

-- CreateIndex
CREATE INDEX "coupon_account_id_state_idx" ON "coupon"("account_id", "state");

-- CreateIndex
CREATE INDEX "job_group_id_deposited_at_idx" ON "job"("group_id", "deposited_at");

-- CreateIndex
CREATE INDEX "job_rate_key_available_at_idx" ON "job"("rate_key", "available_at");

-- CreateIndex
CREATE INDEX "job_batch_id_idx" ON "job"("batch_id");

-- CreateIndex
CREATE INDEX "job_account_id_state_idx" ON "job"("account_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_job_id_key" ON "outbox"("job_id");

-- CreateIndex
CREATE INDEX "outbox_account_id_delivered_to_queue_idx" ON "outbox"("account_id", "delivered_to_queue");

-- CreateIndex
CREATE INDEX "blast_account_id_idx" ON "blast"("account_id");

-- CreateIndex
CREATE INDEX "blast_group_group_id_idx" ON "blast_group"("group_id");

-- CreateIndex
CREATE INDEX "reservation_cooldown_job_id_idx" ON "reservation_cooldown"("job_id");

-- CreateIndex
CREATE INDEX "dispatch_chip_id_idx" ON "dispatch"("chip_id");

-- CreateIndex
CREATE INDEX "dispatch_batch_id_idx" ON "dispatch"("batch_id");

-- CreateIndex
CREATE INDEX "dispatch_message_id_idx" ON "dispatch"("message_id");

-- CreateIndex
CREATE INDEX "daily_balance_account_id_day_idx" ON "daily_balance"("account_id", "day");

-- CreateIndex
CREATE INDEX "lane_lease_account_id_expires_at_idx" ON "lane_lease"("account_id", "expires_at");

-- CreateIndex
CREATE INDEX "redirect_wrapper_account_id_idx" ON "redirect_wrapper"("account_id");

-- CreateIndex
CREATE UNIQUE INDEX "redirect_wrapper_batch_id_group_id_canonical_product_id_key" ON "redirect_wrapper"("batch_id", "group_id", "canonical_product_id");

-- CreateIndex
CREATE INDEX "click_event_batch_id_group_id_idx" ON "click_event"("batch_id", "group_id");

-- CreateIndex
CREATE INDEX "click_event_account_id_ts_idx" ON "click_event"("account_id", "ts");

-- CreateIndex
CREATE INDEX "commission_account_id_campaign_id_idx" ON "commission"("account_id", "campaign_id");

-- CreateIndex
CREATE INDEX "commission_account_id_group_id_idx" ON "commission"("account_id", "group_id");

-- CreateIndex
CREATE INDEX "off_platform_commission_account_id_idx" ON "off_platform_commission"("account_id");

-- CreateIndex
CREATE INDEX "read_receipt_account_id_message_id_idx" ON "read_receipt"("account_id", "message_id");

-- CreateIndex
CREATE INDEX "read_receipt_account_id_created_at_idx" ON "read_receipt"("account_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "read_receipt_account_id_message_id_user_hash_key" ON "read_receipt"("account_id", "message_id", "user_hash");

-- CreateIndex
CREATE INDEX "group_member_account_id_idx" ON "group_member"("account_id");

-- CreateIndex
CREATE INDEX "group_member_group_id_idx" ON "group_member"("group_id");

-- CreateIndex
CREATE INDEX "member_event_account_id_group_id_ts_idx" ON "member_event"("account_id", "group_id", "ts");

-- CreateIndex
CREATE INDEX "member_event_account_id_ts_idx" ON "member_event"("account_id", "ts");

-- CreateIndex
CREATE INDEX "invite_link_account_id_state_idx" ON "invite_link"("account_id", "state");

-- CreateIndex
CREATE INDEX "invite_link_group_group_id_idx" ON "invite_link_group"("group_id");

-- CreateIndex
CREATE INDEX "invite_click_event_invite_link_id_ts_idx" ON "invite_click_event"("invite_link_id", "ts");

-- CreateIndex
CREATE INDEX "invite_click_event_account_id_ts_idx" ON "invite_click_event"("account_id", "ts");

-- CreateIndex
CREATE INDEX "notification_account_id_read_created_at_idx" ON "notification"("account_id", "read", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "notification_account_id_dedup_key_key" ON "notification"("account_id", "dedup_key");

-- CreateIndex
CREATE INDEX "force_action_account_id_campaign_id_idx" ON "force_action"("account_id", "campaign_id");

-- CreateIndex
CREATE UNIQUE INDEX "force_action_account_id_idempotency_key_key" ON "force_action"("account_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "revert_batch_account_id_batch_id_key" ON "revert_batch"("account_id", "batch_id");

-- AddForeignKey
ALTER TABLE "chip" ADD CONSTRAINT "chip_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_auth" ADD CONSTRAINT "chip_auth_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_outbound_durable" ADD CONSTRAINT "chip_outbound_durable_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_outbound_durable" ADD CONSTRAINT "chip_outbound_durable_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group" ADD CONSTRAINT "group_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group" ADD CONSTRAINT "group_preferred_chip_id_fkey" FOREIGN KEY ("preferred_chip_id") REFERENCES "chip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_group" ADD CONSTRAINT "chip_group_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_group" ADD CONSTRAINT "chip_group_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_group" ADD CONSTRAINT "chip_group_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_assignment" ADD CONSTRAINT "group_assignment_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign" ADD CONSTRAINT "campaign_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign" ADD CONSTRAINT "campaign_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "template"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign" ADD CONSTRAINT "campaign_coupon_id_fkey" FOREIGN KEY ("coupon_id") REFERENCES "coupon"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_group" ADD CONSTRAINT "campaign_group_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_group" ADD CONSTRAINT "campaign_group_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_link_status" ADD CONSTRAINT "campaign_link_status_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_link_status" ADD CONSTRAINT "campaign_link_status_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_link_status" ADD CONSTRAINT "campaign_link_status_canonical_product_id_fkey" FOREIGN KEY ("canonical_product_id") REFERENCES "canonical_product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_thumbnail" ADD CONSTRAINT "product_thumbnail_canonical_product_id_fkey" FOREIGN KEY ("canonical_product_id") REFERENCES "canonical_product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resolution_cache" ADD CONSTRAINT "resolution_cache_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resolution_cache" ADD CONSTRAINT "resolution_cache_canonical_product_id_fkey" FOREIGN KEY ("canonical_product_id") REFERENCES "canonical_product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_shopee_key" ADD CONSTRAINT "account_shopee_key_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_map" ADD CONSTRAINT "subid_map_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_map" ADD CONSTRAINT "subid_map_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_campaign_map" ADD CONSTRAINT "subid_campaign_map_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_campaign_map" ADD CONSTRAINT "subid_campaign_map_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affiliate_link_cache" ADD CONSTRAINT "affiliate_link_cache_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affiliate_link_cache" ADD CONSTRAINT "affiliate_link_cache_canonical_product_id_fkey" FOREIGN KEY ("canonical_product_id") REFERENCES "canonical_product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affiliate_link_cache" ADD CONSTRAINT "affiliate_link_cache_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "affiliate_link_cache" ADD CONSTRAINT "affiliate_link_cache_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "template" ADD CONSTRAINT "template_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variable" ADD CONSTRAINT "variable_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variable_value" ADD CONSTRAINT "variable_value_variable_id_fkey" FOREIGN KEY ("variable_id") REFERENCES "variable"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "coupon" ADD CONSTRAINT "coupon_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job" ADD CONSTRAINT "job_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job" ADD CONSTRAINT "job_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rate_key_release" ADD CONSTRAINT "rate_key_release_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_tombstone" ADD CONSTRAINT "job_tombstone_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "job"("job_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blast" ADD CONSTRAINT "blast_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blast_group" ADD CONSTRAINT "blast_group_blast_id_fkey" FOREIGN KEY ("blast_id") REFERENCES "blast"("blast_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "blast_group" ADD CONSTRAINT "blast_group_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_cooldown" ADD CONSTRAINT "reservation_cooldown_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_cooldown" ADD CONSTRAINT "reservation_cooldown_canonical_product_id_fkey" FOREIGN KEY ("canonical_product_id") REFERENCES "canonical_product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reservation_cooldown" ADD CONSTRAINT "reservation_cooldown_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "job"("job_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispatch" ADD CONSTRAINT "dispatch_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_balance" ADD CONSTRAINT "daily_balance_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_balance" ADD CONSTRAINT "daily_balance_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lane_lease" ADD CONSTRAINT "lane_lease_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lane_lease" ADD CONSTRAINT "lane_lease_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lane_lease" ADD CONSTRAINT "lane_lease_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "redirect_wrapper" ADD CONSTRAINT "redirect_wrapper_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "redirect_wrapper" ADD CONSTRAINT "redirect_wrapper_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "click_event" ADD CONSTRAINT "click_event_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "click_event" ADD CONSTRAINT "click_event_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission" ADD CONSTRAINT "commission_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "off_platform_commission" ADD CONSTRAINT "off_platform_commission_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "read_receipt" ADD CONSTRAINT "read_receipt_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invite_link" ADD CONSTRAINT "invite_link_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invite_link_group" ADD CONSTRAINT "invite_link_group_invite_link_id_fkey" FOREIGN KEY ("invite_link_id") REFERENCES "invite_link"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invite_link_group" ADD CONSTRAINT "invite_link_group_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "group_invite_cache" ADD CONSTRAINT "group_invite_cache_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invite_click_event" ADD CONSTRAINT "invite_click_event_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invite_click_event" ADD CONSTRAINT "invite_click_event_invite_link_id_fkey" FOREIGN KEY ("invite_link_id") REFERENCES "invite_link"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification" ADD CONSTRAINT "notification_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "force_action" ADD CONSTRAINT "force_action_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "force_action" ADD CONSTRAINT "force_action_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "force_action" ADD CONSTRAINT "force_action_canonical_product_id_fkey" FOREIGN KEY ("canonical_product_id") REFERENCES "canonical_product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "force_action" ADD CONSTRAINT "force_action_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "group"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "revert_batch" ADD CONSTRAINT "revert_batch_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_dedup" ADD CONSTRAINT "ingestion_dedup_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ============================================================================
-- Row-Level Security: multi-tenant isolation by account_id.
-- App connects as DB owner => FORCE ROW LEVEL SECURITY (owner bypasses policy
-- otherwise). The session account is set by `SET LOCAL app.account_id = '<uuid>'`
-- inside a transaction (withAccount helper). current_setting(..., true) returns
-- NULL when unset => no rows (fail-closed).
-- ============================================================================
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.table_name FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.column_name = 'account_id'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', t);
    EXECUTE format(
      'CREATE POLICY account_isolation ON public.%I '
      || 'USING (account_id = current_setting(''app.account_id'', true)) '
      || 'WITH CHECK (account_id = current_setting(''app.account_id'', true));', t);
  END LOOP;
END $$;

-- Root table `account`: no account_id; isolate by its own PK id.
ALTER TABLE public.account ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON public.account
  USING (id = current_setting('app.account_id', true))
  WITH CHECK (id = current_setting('app.account_id', true));

-- Metric salt backfill (pgcrypto). NO FORCE so the UPDATE (without app.account_id
-- set) can touch existing rows, then re-FORCE.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
ALTER TABLE public.account NO FORCE ROW LEVEL SECURITY;
UPDATE public.account SET metric_salt = encode(gen_random_bytes(32), 'hex') WHERE metric_salt = '';
ALTER TABLE public.account FORCE ROW LEVEL SECURITY;
