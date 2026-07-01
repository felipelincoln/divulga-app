// @divulga/api — TRIGGERS for the producers (campaign paste + quick blast).
//
// Thin wiring: loads the CampaignSnapshot from the database and delegates the
// LOGIC to the @divulga/domain producers. The API reimplements NOTHING — it only
// builds the snapshot (template/coupon/variables/eligible groups) and calls
// processLink / blastQuick. The real send leaves via outbox → relay → queue.

import { randomUUID } from "node:crypto";

import { prisma, withAccount } from "@divulga/db";
import { createShopeeFromEnv, type ShopeeClient } from "@divulga/shopee";
import { controlsRuntimeForAccount, shopeeForAccount } from "@divulga/workers";
import {
  openLinkStatus,
  loadCampaignSnapshot as loadCampaignSnapshotDb,
  createWrapperPort,
  blastQuick,
  force,
  prepareCampaignPosts,
  processLink,
  seedLinkStatusCount,
  type CampaignSnapshot,
  type QuickBlastInput,
  type PipelineDeps,
  type ProcessLinkResult,
  type RevertDeps,
} from "@divulga/domain";
import type { Cancellation } from "@divulga/contracts";
import type { AccountId } from "@divulga/queue";
import type { Context } from "./context.js";

/**
 * Loads the campaign snapshot from the database: ELIGIBLE target groups (active
 * state, membership === active, enabled), template, variables, coupon,
 * preview and cooldown duration (campaign override ?? account). The assembly
 * lives in @divulga/domain (producers/snapshot) — reused by the worker ingestion.
 */
export function loadCampaignSnapshot(
  accountId: string,
  campaignId: string,
): Promise<CampaignSnapshot | null> {
  return loadCampaignSnapshotDb(prisma, accountId, campaignId);
}

/**
 * Click-tracking wrapper (/r/) from the environment. `undefined` if the env is
 * not set → the pipeline degrades to a raw link (the tracking wrap is a no-op).
 * SAME wiring as the worker (per-account pipeline deps) so that paste/blast wrap
 * identically.
 */
function wrapperFromEnv() {
  const baseUrl = process.env.REDIRECT_BASE_URL;
  if (!baseUrl) return undefined;
  return createWrapperPort({ db: prisma, baseUrl });
}

/** Default producer deps — REAL Shopee (built from the environment). */
export function defaultDeps(shopee: ShopeeClient = createShopeeFromEnv()): PipelineDeps {
  return { shopee, db: prisma, wrapper: wrapperFromEnv() };
}

/**
 * Producer deps ALREADY carrying the ACCOUNT keys (C7): resolves the per-account
 * ShopeeClient (decrypts the appSecret at the edge; memoized). With active keys,
 * `deps.shopee.account` is exposed → paste with `convertAffiliate` generates a
 * real link. Without keys → central-only facade (generic).
 */
export async function defaultDepsForAccount(accountId: string): Promise<PipelineDeps> {
  return { shopee: await shopeeForAccount(accountId), db: prisma, wrapper: wrapperFromEnv() };
}

/**
 * CAMPAIGN route via PASTE: the UI pastes 1 link → resolve/reserve/assemble/persist
 * per group. (No onInbound/wire dedup; the pipeline is the same as ingestion.)
 * Resolves the per-account deps (account Shopee keys) BEFORE processing.
 *
 * A3 — OPENS the campaign_link_status (per-link log): `openLinkStatus` creates the
 * ⌛ received row BEFORE the pipeline and `seedLinkStatusCount` seeds the expected
 * count AFTER (or closes immediately ❌/⚠️ when nothing was blasted). Previously
 * only ingestion (the inbound group) opened the log; paste fell outside the record.
 * Without real messageId/key (paste does not come from the wire), we use synthetic
 * placeholders — the WhatsApp reaction is only for source=inbound_group (paste
 * shows status in the UI).
 */
export async function triggerPaste(
  accountId: string,
  campaignId: string,
  rawLink: string,
  deps?: PipelineDeps,
): Promise<ProcessLinkResult> {
  const d = deps ?? (await defaultDepsForAccount(accountId));
  const campaign = await loadCampaignSnapshot(accountId, campaignId);
  if (!campaign) {
    throw new Error(`campaign ${campaignId} not found`);
  }

  // A3 — opens the ⌛ log row BEFORE processing (paste has no wire message).
  const linkStatusId = await openLinkStatus(
    { db: prisma },
    {
      accountId,
      campaignId,
      messageId: `colagem:${randomUUID()}`,
      key: null,
      rawLink,
    },
  );

  const r = await processLink(d, { accountId: accountId as AccountId, campaign, rawLink });

  // A3 — seeds the expected count (in_progress) or closes immediately when nothing
  // went out (❌ invalid link / no coverage · ⚠️ everything in cooldown). Closing by
  // real delivery is aggregated by the campaign feedback at the terminal.
  await seedLinkStatusCount({ db: prisma }, linkStatusId, accountId, r, r.cycle ?? null);

  return r;
}

/** QUICK BLAST route: raw message + ad-hoc groups (pass-through). */
export async function triggerQuickBlast(
  e: QuickBlastInput,
  deps?: PipelineDeps,
): Promise<{ accepted: number; skipped: string[] }> {
  const d = deps ?? (await defaultDepsForAccount(e.accountId as string));
  return blastQuick(d, e);
}

// ── CONTROLS §1 — FORCE (resolve+assemble at the edge; delegates to domain force) ──

export interface ForceLinkInput {
  accountId: string;
  campaignId: string;
  rawLink: string;
  /** subset of target groups (absent = all eligible targets). */
  groupIds?: readonly string[];
  /** idempotency-key of the force ACTION (header) — derives the forced_seq. */
  idempotencyKey: string;
  /** who forced (audit). */
  who: string;
}

export interface ForceItem {
  groupId: string;
  result: "forced" | "blocked";
  jobId?: string;
  alreadyExisted?: boolean;
  reason?: "original_in_flight";
}

export type ForceLinkResult =
  | { outcome: "link_invalid" | "transient_error" }
  | {
      outcome: "resolved";
      canonicalProductId: string;
      forced: number;
      blocked: number;
      items: ForceItem[];
    };

/**
 * FORCE trigger: resolves the link→product and assembles the `post` per group
 * (`prepareCampaignPosts`, which reuses the tested pipeline), then delegates EACH
 * (product × group) to the domain `force` — which handles the forced reservation
 * (forced_seq), the block-on-original-in-flight, the audit and the job+outbox
 * write in a single TX. The relay deposits the forced jobs onto the queue.
 *
 * Idempotent by idempotency_key (same key for all groups of the click; the domain
 * dedups by force_action). The campaign's blast policy travels in the forced job
 * (same windows/interval); rate_key = group (as in the campaign). The forced job
 * RESPECTS the campaign window: domain `force` stamps its `round_at` from
 * firstWindowOpen(now, window, days, tz) — it fires now if inside the window, else
 * holds to the next window open (no 3am blasts), since the claim path does not
 * re-apply the window (a campaign job is claimable once its round is released).
 */
export async function forceLink(e: ForceLinkInput): Promise<ForceLinkResult> {
  const deps = await defaultDepsForAccount(e.accountId);
  const campaign = await loadCampaignSnapshot(e.accountId, e.campaignId);
  if (!campaign) throw new Error(`campaign ${e.campaignId} not found`);

  const prep = await prepareCampaignPosts(
    deps,
    { accountId: e.accountId as AccountId, campaign, rawLink: e.rawLink },
    e.groupIds,
  );
  if (prep.outcome !== "resolved") return { outcome: prep.outcome };

  const blastPolicy = campaign.policy
    ? {
        window: campaign.policy.window,
        week_days: campaign.policy.week_days,
        interval_sec: campaign.policy.interval_sec,
      }
    : undefined;

  const items: ForceItem[] = [];
  let forced = 0;
  let blocked = 0;

  for (const p of prep.posts) {
    const r = await force(
      { db: prisma },
      {
        accountId: e.accountId,
        campaignId: e.campaignId,
        rawLink: e.rawLink,
        canonicalProductId: prep.canonicalProductId,
        groupId: p.groupId,
        // idempotency-key per (click × group): the forced_seq derivation must be
        // UNIQUE per group (otherwise two groups would collide in the audit by
        // (account × idempotency_key)). Preserves idempotency of the whole click.
        idempotencyKey: `${e.idempotencyKey}:${p.groupId}`,
        who: e.who,
        post: p.post,
        rateKey: p.rateKey,
        ...(blastPolicy ? { blastPolicy } : {}),
        // The campaign window/days are evaluated in the account's tz so the forced
        // job's round_at respects the window (no 3am blasts — Bug 3).
        timezone: campaign.timezone,
        cooldownDurationMs: campaign.cooldownDurationMs,
      },
    );
    if (r.result === "forced") {
      forced++;
      items.push({ groupId: p.groupId, result: "forced", jobId: r.jobId, alreadyExisted: r.alreadyExisted });
    } else {
      blocked++;
      items.push({ groupId: p.groupId, result: "blocked", reason: r.reason });
    }
  }

  return { outcome: "resolved", canonicalProductId: prep.canonicalProductId, forced, blocked, items };
}

// ── CONTROLS §2 — REVERT (live hooks via the orchestration runtime) ──────────

/**
 * Builds the `RevertDeps` for the routers (campaigns/blast). In ALL-IN-ONE the
 * orchestration published `{ queue, registry }` per account in
 * `controlsRuntimeForAccount` → revert REALLY cancels pendings (queue.cancel) and
 * revokes sent ones via the LIVE transport of the chip that dispatched
 * (transportByChip). In the SPLIT deploy (api/workers separate) the runtime is
 * null IN THIS process and we fall back to conservative no-op stubs: cancel=∅ +
 * transport=null → everything "not_actionable", no destructive effect. The
 * cross-process revoke is // WIRE-PROD (infra later).
 *
 * `groupJid` is always real (local lookup on Group.jid). `notif` comes from ctx.
 */
export function revertDeps(ctx: Context): RevertDeps {
  const rt = controlsRuntimeForAccount(ctx.accountId);
  return {
    db: ctx.db,
    queue: rt
      ? rt.queue
      : {
          // SPLIT: no live queue in this process → nothing to cancel (// WIRE-PROD).
          async cancel(_accountId: string, _target: Cancellation) {
            return { cancelled: [], ignored: [] };
          },
        },
    transportByChip: rt ? rt.transportByChip : () => null,
    groupJid: async (groupId: string) => {
      const g = await withAccount(
        ctx.accountId,
        (tx) => tx.group.findUnique({ where: { id: groupId }, select: { jid: true } }),
        ctx.db,
      );
      return g?.jid ?? null;
    },
    notif: ctx.notif,
  };
}
