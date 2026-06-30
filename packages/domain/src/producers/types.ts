// PRODUCERS — shared types (campaign snapshot + deps + results).
//
// The producers layer is the BRIDGE between the ready-made mechanisms
// (@divulga/shopee, @divulga/domain assembly, @divulga/db) and the
// @divulga/queue substrate. It ONLY WRITES (resolves, reserves, assembles,
// persists job+outbox) — it never pulls from the queue.

import type { PrismaClient } from "@divulga/db";
import type { ShopeeClient } from "@divulga/shopee";
import type { AccountId, GroupId } from "@divulga/queue";
import type { BlastId, CouponConfig, VariableConfig } from "@divulga/contracts";
import type { NotificationsPort } from "../notifications/port.js";
import type { PreviewConfig } from "../assembly/types.js";

/** Dependencies shared across the entire producers pipeline. */
export interface PipelineDeps {
  shopee: ShopeeClient;
  db: PrismaClient;
  /**
   * Notifications port (additive side effect). Default = no-op. Emits:
   *  - `resolucao_indisponivel` (entity=campaign) when the Shopee link doesn't
   *    resolve due to a transient failure (the campaign reschedules/re-enqueues);
   *  - `chaves_shopee_falharam` (entity=credential) when `generateAffiliateLink`
   *    throws `chaves_invalidas` in operation (the campaign pauses, never falls
   *    back to generic silently).
   * Best-effort; does NOT alter the pipeline's return/throw.
   */
  notif?: NotificationsPort;
  /**
   * CLICK-TRACKING port (additive effect on the post's link). Wraps the REAL
   * product link (generic OR affiliate) in the redirect_wrapper and returns the
   * short URL `/r/:batch/:group/:token` — THAT is what goes in the post, not the
   * raw link. The redirector 302s to `destination` and counts the click
   * (metricas.md §atribuição).
   *
   * Idempotent get-or-create per (batch_id=campaign, group_id): the edge ties
   * this to `getOrCreateWrapper` + a Prisma WrapperStore (inside withAccount).
   * Runs OUTSIDE the group TX (idempotent per pair). DEFAULT absent → the
   * pipeline falls back to the raw link (graceful degradation: posting without
   * tracking > not posting).
   */
  wrapper?: WrapperPort;
  /** Injectable clock (deterministic tests). Default = Date.now. */
  now?: () => Date;
}

/**
 * Wraps a real link in the redirect_wrapper and returns the `/r/` URL ready for
 * the post. `batchId` = campaign_id; `destination` = real link (generic/affiliate).
 * `canonicalProductId` refines the wrapper's KEY (destination+slug per PRODUCT):
 * without it, all products of the same campaign would reuse the 1st product's
 * wrapper. Quick blast (no product) uses '' when wrapping links.
 */
export interface WrapperPort {
  (p: {
    accountId: string;
    batchId: string;
    groupId: string;
    canonicalProductId: string;
    destination: string;
  }): Promise<string>;
}

/**
 * Campaign snapshot ALREADY loaded from the database — everything the pipeline
 * needs to resolve/assemble/fan-out without reopening queries. The API layer
 * assembles this.
 */
export interface CampaignSnapshot {
  campaignId: string;
  accountId: AccountId;
  /** eligible target groups (already filtered by membership/curation by the API). */
  groups: GroupId[];
  /** inline template body (validated on edit; assembly re-validates). */
  templateBody: string;
  /** account-wide active variables (contracts shape). */
  variables: readonly VariableConfig[];
  /** eligible coupons (best applicable picked per product at assembly). */
  coupons: readonly CouponConfig[];
  preview: PreviewConfig;
  /** card (link preview) vs media (image file). */
  previewMode: "card" | "media";
  /** scheduling policy that travels in the job (window/days/interval). */
  policy?: {
    window: { start: string; end: string };
    week_days: number[];
    interval_sec: number;
    /** precise inter-round spacing (ms) — drives the round cursor (cadence). */
    interval_ms: number;
  };
  /** account IANA timezone — window/days are evaluated in THIS tz (cadence). */
  timezone: string;
  /** convert to the account's affiliate link (only with the account's keys). */
  convertAffiliate: boolean;
  /** cooldown cycle duration in ms (account-wide dedup cooldown). */
  cooldownDurationMs: number;
}

/** Input of the single-link pipeline (shared: ingestion ↔ paste). */
export interface ProcessLinkInput {
  accountId: AccountId;
  campaign: CampaignSnapshot;
  rawLink: string;
  /** if it came from ingestion (for the reaction) — optional. */
  linkStatusId?: string;
}

/** Output of the pipeline — counters for the monotonic reaction. */
export interface ProcessLinkResult {
  outcome: "resolved" | "link_invalid" | "transient_error";
  canonicalProductId?: string;
  /**
   * The group ids this link fanned out to (the resolved target set at ingestion).
   * Persisted on the CampaignLinkStatus (`targetGroups`) so the per-dispatch log
   * derives its (link × group) rows from the HISTORICAL fan-out target, not the
   * mutable `campaign_group`. Empty when there was no resolution/coverage.
   */
  targetGroups: string[];
  /** eligible targets (membership/curation ok). */
  expectedGroups: number;
  /** ones that actually became job+outbox. */
  firedGroups: number;
  /** skipped because a reservation already exists in the cycle. */
  groupsInCooldown: number;
  /** dedup per canonical product (no-op): all reservations already taken. */
  alreadyProcessed: boolean;
  /**
   * Fan-out cooldown cycle (= the `cycle` of the generated reservations). The
   * link-status records it so the terminal handler can match the row by
   * (campaign×product×cycle). Absent when there was no resolution (invalid link /
   * transient / no product).
   */
  cycle?: bigint;
}

/** Input of the quick blast (free passthrough). */
export interface QuickBlastInput {
  accountId: AccountId;
  /** idempotency-key generated ON THE CLIENT (covers double-click/replay). */
  blastId: BlastId;
  /** raw → becomes post.text. */
  message: string;
  /** optional (image/video/doc). */
  media?: {
    type: "image" | "video" | "document";
    ref: string;
    mimetype?: string;
    caption?: string;
  };
  /** ad-hoc groups. */
  groups: GroupId[];
}

/** Inbound message from the entry group (transport edge). */
export interface InboundMsg {
  accountId: AccountId;
  /** @g.us of the entry group. */
  entryGroupJid: string;
  /** WhatsApp wire id. */
  messageId: string;
  /** key to apply the react later (opaque). */
  key: unknown;
  /** message body (contains the link). */
  text: string;
  /** which chip received it (cross-chip dedup). */
  chipId: string;
}
