// PRODUCERS §1 — single-link PIPELINE (shared: ingestion ↔ paste).
//
// Core reused by both sources (CampaignSource.entry_group and .paste). Order of
// operations:
//
//   A. RESOLVE (network; cache-first, outside TX) — Shopee's 3 outcomes.
//   B. DEDUP by CANONICAL PRODUCT — emerges from the reservations per
//      (product×group×cycle).
//   C. SELECT eligible target groups (already filtered in the snapshot).
//   D. Per group, in a SINGLE withAccount TX: RESERVE → ASSEMBLE → JOB+OUTBOX.
//
// Invariants:
//  - reservation + job write in the SAME TX ⇒ never a phantom reservation nor a
//    job-without-reservation; if assembly throws, the rollback includes the
//    reservation.
//  - deterministic job_id ⇒ replay/double-click are no-ops (the queue does an
//    idempotent upsert + tombstone-check; here the outbox uses skipDuplicates).
//  - the job does NOT go to the queue here — only to the outbox; the RELAY (§4)
//    deposits it.

import { Prisma } from "@divulga/db";
import { withAccount } from "@divulga/db";
import {
  getOrCreateCanonicalProduct,
  getOrCreateAffiliateLink,
  saveResolution,
  readResolution,
  rebuildProductLink,
  registerSubidMap,
  registerSubidCampaignMap,
  ShopeeError,
} from "@divulga/shopee";
import type { CanonicalProduct as ShopeeProduct } from "@divulga/shopee";
import type { Job } from "@divulga/contracts";

import { NOTIF_NOOP } from "../notifications/port.js";
import { buildPost } from "../assembly/assemble.js";
import type { CanonicalProduct as AssemblyProduct } from "../assembly/types.js";
import { cooldownCycle, campaignJobId } from "./ids.js";
import { firstWindowOpen, advanceRound } from "./schedule.js";
import type {
  CampaignSnapshot,
  PipelineDeps,
  ProcessLinkInput,
  ProcessLinkResult,
} from "./types.js";

/** Shopee subId accepts only alphanumerics, ≤50 — derive a safe namespace from the id. */
function safeSubId(id: string): string {
  return id.replace(/[^A-Za-z0-9]/g, "").slice(0, 50) || "x";
}

/** Translates Shopee's canonical product into the assembly product (pure). */
function toAssembly(prod: ShopeeProduct): AssemblyProduct {
  return {
    shopId: prod.shopId,
    itemId: prod.itemId,
    name: prod.name,
    price: prod.priceMin,
    safeImage: prod.imageUrl,
    degraded: prod.degraded,
  };
}

/**
 * Resolves the link (cache-first) and returns the canonical product + id, or an
 * edge outcome. Runs OUTSIDE any group TX (does network).
 */
async function resolve(
  deps: PipelineDeps,
  accountId: string,
  rawLink: string,
): Promise<
  | { ok: true; canonicalProductId: string; product: ShopeeProduct }
  | { ok: false; outcome: "link_invalid" | "transient_error" }
> {
  const now = (deps.now ?? (() => new Date()))();

  // A.1 — recent cache HIT?
  const cache = await readResolution(accountId, rawLink, deps.db);
  if (cache) {
    if (cache.outcome === "invalid_definitive") {
      return { ok: false, outcome: "link_invalid" };
    }
    if (cache.outcome === "transient_failure") {
      return { ok: false, outcome: "transient_error" };
    }
    // resolved: we need the product to assemble. Even on a HIT we re-resolve for
    // the product snapshot (cheap in the fake; in real the canonical product
    // already holds the data). Here we resolve via central — the cache covers
    // the decision.
  }

  // A.2 — miss/resolved: resolve via the central key (3 outcomes).
  const outcome = await deps.shopee.central.resolve(rawLink, accountId);

  if (outcome.type === "invalid_definitive") {
    await saveResolution(accountId, rawLink, { outcome: "invalid_definitive" }, deps.db);
    return { ok: false, outcome: "link_invalid" };
  }
  if (outcome.type === "transient_failure") {
    await saveResolution(
      accountId,
      rawLink,
      {
        outcome: "transient_failure",
        attempts: (cache?.attempts ?? 0) + 1,
        nextAttemptAt: new Date(now.getTime() + 60_000),
      },
      deps.db,
    );
    return { ok: false, outcome: "transient_error" };
  }

  // resolved → get-or-create the canonical product (cross-account, no RLS).
  const { id: canonicalProductId } = await getOrCreateCanonicalProduct(outcome.product, deps.db);
  await saveResolution(
    accountId,
    rawLink,
    { outcome: "resolved", canonicalProductId },
    deps.db,
  );
  return { ok: true, canonicalProductId, product: outcome.product };
}

/**
 * CLICK-TRACKING: wraps the REAL link (generic/affiliate) in the redirect_wrapper
 * and returns the short URL `/r/:batch/:grupo/:token` — that's what goes in the
 * post (the redirector 302s to the real link and counts the click). Idempotent
 * get-or-create per (campaign×group). Without `deps.wrapper` (default), returns
 * the raw link unchanged (graceful degradation). batch_id = campaign_id
 * (metricas.md §atribuição).
 */
async function wrapForTracking(
  deps: PipelineDeps,
  e: ProcessLinkInput,
  canonicalProductId: string,
  groupId: string,
  realLink: string,
): Promise<string> {
  if (!deps.wrapper) return realLink;
  return deps.wrapper({
    accountId: e.accountId,
    batchId: e.campaign.campaignId,
    groupId,
    // PER-PRODUCT key: each product in the campaign has its own wrapper (destination/slug).
    canonicalProductId,
    destination: realLink,
  });
}

/**
 * Generates the post link for a group: affiliate (if the campaign converts AND
 * there are account keys) or generic rebuilt from the canonical pair (NEVER the
 * pasted originUrl). The real link is then WRAPPED in the redirect_wrapper for
 * click-tracking (the `/r/` URL is what goes in the post). Does network on a MISS
 * — runs BEFORE the group TX (the cache + the wrapper get-or-create cover replay).
 */
async function groupLink(
  deps: PipelineDeps,
  e: ProcessLinkInput,
  canonicalProductId: string,
  product: ShopeeProduct,
  groupId: string,
): Promise<string> {
  const generic = rebuildProductLink({ shopId: product.shopId, itemId: product.itemId });
  if (!e.campaign.convertAffiliate || !deps.shopee.account) {
    return wrapForTracking(deps, e, canonicalProductId, groupId, generic);
  }
  try {
    // subId2 = the SAME derivation that goes in the link (safeSubId of groupId).
    // The Shopee report returns this subId2 in utmContent; reconciliation calls
    // readSubidMap(accountId, subId2) to recover the group. Without registering
    // the map, ALL own-campaign commission falls into "unattributed". We register
    // BEFORE generating the link (append-only/idempotent; ON CONFLICT DO NOTHING).
    const subId2Group = safeSubId(groupId);
    const subId1Campaign = safeSubId(e.campaign.campaignId);
    await registerSubidMap(e.accountId, subId2Group, groupId, deps.db);
    // subId1 = safeSubId(campaign_id) is namespaced/lossy → write the inverse map
    // subId1→campaign_id (append-only) so reconciliation can resolve the campaign
    // from the Shopee report. Without this, commission would attribute by the raw
    // subId. (C9)
    await registerSubidCampaignMap(e.accountId, subId1Campaign, e.campaign.campaignId, deps.db);
    const { shortLink } = await getOrCreateAffiliateLink(
      {
        accountId: e.accountId,
        canonicalProductId,
        campaignId: e.campaign.campaignId,
        groupId,
      },
      () =>
        deps.shopee.account!.generateAffiliateLink(
          { shopId: product.shopId, itemId: product.itemId },
          { campaign: subId1Campaign, group: subId2Group },
        ),
      deps.db,
    );
    return wrapForTracking(deps, e, canonicalProductId, groupId, shortLink);
  } catch (err) {
    // ACCOUNT KEYS failed IN OPERATION (they were active) → warn the user and
    // pause the campaign (never silently fall back to generic). Additive side
    // effect: the notification is best-effort and the original throw PROPAGATES
    // unchanged (rollback).
    if (err instanceof ShopeeError && err.kind === "invalid_keys") {
      await (deps.notif ?? NOTIF_NOOP).emit({
        type: "shopee_keys_failed",
        entityRef: e.accountId,
      });
    }
    throw err;
  }
}

/** A post already assembled for a group (no reservation/job written yet). */
export interface PreparedPost {
  groupId: string;
  post: Job["post"];
  link: string;
  rateKey: string;
}

export type PrepareResult =
  | { outcome: "link_invalid" | "transient_error" }
  | {
      outcome: "resolved";
      canonicalProductId: string;
      cycle: bigint;
      posts: PreparedPost[];
    };

/**
 * PREPARES (without writing) a link's posts for a subset of groups — reuses the
 * SAME resolve + link generation (affiliate/generic + tracking wrapper) +
 * assembly as `processLink`, but does NOT touch reservation/job/outbox. It's the
 * pre-step that CONTROLS §1 (Force) needs: resolve link→product and assemble the
 * `post` before delegating to the domain `force` (which handles the forced
 * reservation + audit).
 *
 * `groupIds`, when given, restricts to the requested groups THAT ARE ALSO
 * eligible campaign targets (intersection with the snapshot); absent = all
 * targets.
 */
export async function prepareCampaignPosts(
  deps: PipelineDeps,
  e: ProcessLinkInput,
  groupIds?: readonly string[],
): Promise<PrepareResult> {
  const now = (deps.now ?? (() => new Date()))();

  const res = await resolve(deps, e.accountId, e.rawLink);
  if (!res.ok) return { outcome: res.outcome };
  const { canonicalProductId, product } = res;

  const target = e.campaign.groups as readonly string[];
  const groups = groupIds
    ? target.filter((g) => groupIds.includes(g))
    : target;

  const cycle = cooldownCycle(now.getTime(), e.campaign.cooldownDurationMs);
  const posts: PreparedPost[] = [];

  for (const groupId of groups) {
    const jobId = campaignJobId({ accountId: e.accountId, canonicalProductId, groupId, cycle });
    const link = await groupLink(deps, e, canonicalProductId, product, groupId);
    const { post } = buildPost({
      jobId,
      product: toAssembly(product),
      link,
      templateBody: e.campaign.templateBody,
      variables: e.campaign.variables,
      coupon: e.campaign.coupon ?? null,
      preview: e.campaign.preview,
      mode: e.campaign.previewMode === "media" ? "media" : "card",
    });
    posts.push({ groupId, post, link, rateKey: groupId });
  }

  return { outcome: "resolved", canonicalProductId, cycle, posts };
}

/**
 * §1 — processes 1 link: resolve, dedup by canonical product (via reservations),
 * fan-out per group (reserve→assemble→job+outbox). Identical for ingestion and
 * paste.
 */
export async function processLink(
  deps: PipelineDeps,
  e: ProcessLinkInput,
): Promise<ProcessLinkResult> {
  const now = (deps.now ?? (() => new Date()))();
  const empty: ProcessLinkResult = {
    outcome: "resolved",
    targetGroups: [],
    expectedGroups: 0,
    firedGroups: 0,
    groupsInCooldown: 0,
    alreadyProcessed: false,
  };

  // Step A — resolve.
  const res = await resolve(deps, e.accountId, e.rawLink);
  if (!res.ok) {
    // NOTIFICATION (additive side effect): a Shopee transient failure = the link
    // didn't resolve now → "resolution unavailable" (entity=campaign; re-enqueue
    // manually). Coalesces within the catalog window. `link_invalid` is a normal
    // edge outcome (bad user link) and does NOT notify.
    if (res.outcome === "transient_error") {
      await (deps.notif ?? NOTIF_NOOP).emit({
        type: "resolution_unavailable",
        entityRef: e.campaign.campaignId,
      });
    }
    return { ...empty, outcome: res.outcome };
  }
  const { canonicalProductId, product } = res;

  // Step C — target groups (already filtered in the snapshot).
  const groups = e.campaign.groups;
  if (groups.length === 0) {
    // resolved but no coverage → ❌ "no coverage" reaction.
    // NOTIF: `group_uncovered` is NOT wired here. The catalog gate requires a JOB
    // already closed `no_coverage` in the group, which only arises when the
    // campaign has a target group but no curated chip covers it — a transition
    // produced by the coverage sweep (chips/coverage.ts), not in the pipeline
    // (which here never even writes a job since there's no group). Wire it on the
    // edge that closes `no_coverage`, calling
    // emit({type:'group_uncovered', entityRef: groupId}) — emit() itself
    // re-checks the gate. Deferred.
    return { ...empty, outcome: "resolved", canonicalProductId, expectedGroups: 0 };
  }

  const cycle = cooldownCycle(now.getTime(), e.campaign.cooldownDurationMs);

  // Step C.5 — RESERVE THIS ROUND'S round_at (cadence). One link = one round;
  // ALL its group-jobs share the SAME round_at (the round's scheduled instant),
  // computed race-safely from the campaign cursor. quick_blast / no-policy → now.
  // `next` is the value the cursor was advanced TO — kept so we can REVERT the
  // slot when this link fires 0 groups (all in cooldown) and would otherwise burn
  // a cadence interval. With no policy `next === roundAt` (no cursor moved).
  const { roundAt, next } = await reserveRound(deps, e.campaign, now);

  let firedGroups = 0;
  let groupsInCooldown = 0;

  // Step D — per group: reserve → assemble → job+outbox (one TX per group).
  for (const groupId of groups) {
    const jobId = campaignJobId({
      accountId: e.accountId,
      canonicalProductId,
      groupId,
      cycle,
    });

    // Link generated OUTSIDE the TX (does network; idempotent via cache).
    const link = await groupLink(deps, e, canonicalProductId, product, groupId);

    const fired = await withAccount(
      e.accountId,
      async (tx) => {
        // (1) ATOMIC RESERVATION — INSERT ... ON CONFLICT DO UPDATE when `released`.
        // An `attempt`/`definitive` reservation in the cycle → DO NOTHING (natural
        // dedup: the product is already in flight or already delivered this cycle).
        // A `released` reservation (non-delivered terminal of the previous cycle)
        // is a FREE SLOT → re-arm for the retry in the same cycle (without this,
        // `released` would be a dead end). The WHERE in DO UPDATE returns 1 only
        // when it actually re-armed.
        const reserved = await tx.$executeRaw`
          INSERT INTO reservation_cooldown
            (account_id, canonical_product_id, group_id, cooldown_cycle, forced_seq,
             job_id, state, created_at, updated_at)
          VALUES (${e.accountId}, ${canonicalProductId}, ${groupId},
                  ${cycle}, '', ${jobId}, 'attempt'::"CooldownReservationState",
                  ${now}, ${now})
          ON CONFLICT (account_id, canonical_product_id, group_id, cooldown_cycle, forced_seq)
          DO UPDATE SET
            state = 'attempt'::"CooldownReservationState",
            job_id = EXCLUDED.job_id,
            updated_at = ${now}
          WHERE reservation_cooldown.state = 'released'::"CooldownReservationState"
        `;
        if (reserved === 0) {
          return false; // already reserved (attempt/definitive) this cycle → SKIP.
        }

        // (2) ASSEMBLE — pure function (zero I/O). Throws → rollback (reservation included).
        const { post } = buildPost({
          jobId,
          product: toAssembly(product),
          link,
          templateBody: e.campaign.templateBody,
          variables: e.campaign.variables,
          coupon: e.campaign.coupon ?? null,
          preview: e.campaign.preview,
          mode: e.campaign.previewMode === "media" ? "media" : "card",
        });

        // (3) JOB + OUTBOX in the SAME TX.
        const envelope: Job = {
          job_id: jobId,
          account_id: e.accountId as Job["account_id"],
          group_id: groupId as Job["group_id"],
          source: { type: "campaign", campaign_id: e.campaign.campaignId as never },
          batch_id: e.campaign.campaignId as Job["batch_id"],
          rate_key: groupId as string as Job["rate_key"], // campaign: rate_key = group
          post,
          ...(e.campaign.policy
            ? {
                blast_policy: {
                  window: e.campaign.policy.window,
                  week_days: e.campaign.policy.week_days,
                  interval_sec: e.campaign.policy.interval_sec,
                },
              }
            : {}),
        };

        await tx.job.createMany({
          data: [jobRow(envelope, now, roundAt)],
          skipDuplicates: true,
        });
        await tx.outbox.createMany({
          data: [
            {
              accountId: e.accountId,
              jobId,
              payload: envelope as unknown as Prisma.InputJsonValue,
              deliveredToQueue: false,
            },
          ],
          skipDuplicates: true,
        });
        return true;
      },
      deps.db,
    );

    if (fired) firedGroups++;
    else groupsInCooldown++;
  }

  // CURSOR-BURN GUARD — a link whose groups are ALL in cooldown fired 0 jobs, so
  // it must NOT consume a cadence slot (otherwise every later link is pushed
  // forward by one interval). reserveRound already advanced the cursor (roundAt →
  // next); put the slot back with a CONDITIONAL update keyed on `next`, so a
  // concurrent link that legitimately advanced the cursor further isn't clobbered.
  // Only on the campaign path (policy present ⇒ next !== roundAt); quick_blast /
  // no-policy never moved the cursor (next === roundAt) → nothing to revert.
  if (firedGroups === 0 && next.getTime() !== roundAt.getTime()) {
    await withAccount(
      e.campaign.accountId as string,
      (tx) => tx.$executeRaw`
        UPDATE campaign SET next_round_at = ${roundAt}, updated_at = ${now}
        WHERE id = ${e.campaign.campaignId} AND next_round_at = ${next}
      `,
      deps.db,
    );
  }

  return {
    outcome: "resolved",
    canonicalProductId,
    // The fan-out target set captured at ingestion — every group we attempted a
    // reservation for (fired OR cooldown-blocked). The per-dispatch log derives
    // its (link × group) rows from THIS, persisted on the CampaignLinkStatus.
    targetGroups: [...groups],
    expectedGroups: groups.length,
    firedGroups,
    groupsInCooldown,
    alreadyProcessed: firedGroups === 0 && groupsInCooldown === groups.length,
    cycle,
  };
}

/**
 * RACE-SAFE ROUND RESERVATION (cadence core). One inbound link = one "round"
 * blasted to all the campaign's output groups; rounds are spaced by the campaign
 * interval and held inside the window/days. We pre-stamp the round's `round_at`
 * here, anchored to window_open + R×interval (no drift), and advance the campaign
 * cursor.
 *
 * The campaign row is locked `FOR UPDATE` so two concurrent inbound links never
 * grab the same `next_round_at` (each gets a distinct, monotonically-advancing
 * round). Runs in its OWN short transaction (separate from the per-group writes):
 *  - cursor null → roundAt = firstWindowOpen(now);
 *  - else        → roundAt = cursor;
 *  - then cursor := advanceRound(roundAt).
 *
 * If the campaign carries no policy (shouldn't happen for ingestion — window is
 * required — but defensive), returns `now` (free pass) without touching the cursor.
 *
 * Returns BOTH the round's `roundAt` AND the value the cursor was advanced to
 * (`next`): the caller reverts the cursor back to `roundAt` (conditional on
 * `next`) when the link fires 0 groups, so a fully-cooldown link never burns a
 * cadence slot. No-policy → `{ roundAt: now, next: now }` (cursor untouched).
 */
async function reserveRound(
  deps: PipelineDeps,
  campaign: CampaignSnapshot,
  now: Date,
): Promise<{ roundAt: Date; next: Date }> {
  const policy = campaign.policy;
  if (!policy) return { roundAt: now, next: now };

  const window = policy.window;
  const days = policy.week_days;
  const tz = campaign.timezone;
  const intervalMs = policy.interval_ms;

  return withAccount(
    campaign.accountId as string,
    async (tx) => {
      // Lock the campaign row → serialize concurrent round reservations.
      const rows = await tx.$queryRaw<{ next_round_at: Date | null }[]>`
        SELECT next_round_at FROM campaign
        WHERE id = ${campaign.campaignId}
        FOR UPDATE
      `;
      const cursor = rows[0]?.next_round_at ?? null;

      // Clamp to the present: if the cursor fell behind real time (a gap since
      // the last round), don't schedule in the PAST — start fresh from the next
      // window opening. Otherwise the stale backlog of slots all come due at once
      // (a burst instead of interval-spaced rounds).
      const base = firstWindowOpen(now, window, days, tz);
      const roundAt = cursor && cursor.getTime() > base.getTime() ? cursor : base;
      const next = advanceRound(roundAt, intervalMs, window, days, tz);

      await tx.$executeRaw`
        UPDATE campaign SET next_round_at = ${next}, updated_at = ${now}
        WHERE id = ${campaign.campaignId}
      `;
      return { roundAt, next };
    },
    deps.db,
  );
}

/**
 * Job row (createMany) from the envelope.
 *
 * The `job` is written HERE (the outbox FK requires it to exist first), so the relay
 * `deposit` sees it as a `duplicate` and does NOT re-stamp the schedule. The round's
 * `round_at` is computed UPSTREAM (in the domain, from the campaign cursor — see
 * `reserveRound`) and passed in:
 *  - WITHOUT blast_policy (quick blast) → free pass, claimable now.
 *  - WITH policy → `round_at` is the round's scheduled instant; the dispatch-core
 *    claim/release path gates on it (campaign jobs released per the interval clock).
 * `roundAt` defaults to `now` when not provided (force/blast paths).
 */
export function jobRow(
  envelope: Job,
  now: Date,
  roundAt?: Date,
): Prisma.JobCreateManyInput {
  const at = roundAt ?? now;
  return {
    jobId: envelope.job_id,
    accountId: envelope.account_id,
    groupId: envelope.group_id,
    source: envelope.source.type as Prisma.JobCreateManyInput["source"],
    batchId: envelope.batch_id,
    rateKey: envelope.rate_key,
    post: envelope.post as Prisma.InputJsonValue,
    blastPolicy: envelope.blast_policy
      ? (envelope.blast_policy as Prisma.InputJsonValue)
      : Prisma.JsonNull,
    state: "pending",
    // The dispatch-core round schedule. Campaign jobs are gated on it by the
    // release step; quick-blast / force paths default to `now` (free pass).
    roundAt: at,
    depositedAt: now,
  };
}
