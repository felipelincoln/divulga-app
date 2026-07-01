// PRODUCERS §2 — CAMPAIGN_LINK_STATUS + MONOTONIC reaction.
//
// campaign_link_status is the per-LINK log of the entry (1 message from the entry
// group). It aggregates the fan-out across all groups (it has NO group_id).
//
// Reaction in the entry group: ⌛ on receipt → ✅/⚠️/❌ on the outcome, MONOTONIC
// (never regresses). Monotonicity is guaranteed by an UPDATE with the CAS guard
// `applied_reaction = 'hourglass'`: it leaves ⌛ only ONCE; the first terminal
// outcome wins. WhatsApp's `apply react` is best-effort POST-commit.

import { withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";

import type { ProcessLinkResult } from "./types.js";

export interface LinkStatusDeps {
  db: PrismaClient;
  now?: () => Date;
}

/**
 * On receiving the link (ingestion), BEFORE the pipeline: creates the row
 * {status: received, reactionApplied: hourglass}. Applying the ⌛ react on
 * WhatsApp is the edge's responsibility (best-effort), with the `key` stored here.
 */
export async function openLinkStatus(
  deps: LinkStatusDeps,
  args: {
    accountId: string;
    campaignId: string;
    messageId: string;
    key: unknown;
    rawLink: string;
    /** The chip that applied the ⌛ — records the reactor so the FINAL react matches. */
    reactorChipId?: string;
  },
): Promise<string> {
  const now = (deps.now ?? (() => new Date()))();
  return withAccount(
    args.accountId,
    async (tx) => {
      const row = await tx.campaignLinkStatus.create({
        data: {
          accountId: args.accountId,
          campaignId: args.campaignId,
          messageId: args.messageId,
          key: args.key as never,
          reactorChipId: args.reactorChipId ?? null,
          rawLink: args.rawLink,
          status: "received",
          reactionApplied: "hourglass",
          createdAt: now,
        },
        select: { id: true },
      });
      return row.id;
    },
    deps.db,
  );
}

/**
 * Records a NON-LINK message from the entry group as a terminal `no_link` activity
 * row (no fan-out, no product, no WhatsApp react). Feeds the campaign activity feed
 * ("toda mensagem no grupo de entrada"). `rawLink` is empty (there was no link); the
 * row is born terminal — the send-terminal aggregation never touches it (no product/
 * cycle to match).
 */
export async function recordNoLinkStatus(
  deps: LinkStatusDeps,
  args: {
    accountId: string;
    campaignId: string;
    messageId: string;
    key: unknown;
    reactorChipId?: string;
  },
): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  await withAccount(
    args.accountId,
    (tx) =>
      tx.campaignLinkStatus.create({
        data: {
          accountId: args.accountId,
          campaignId: args.campaignId,
          messageId: args.messageId,
          key: args.key as never,
          reactorChipId: args.reactorChipId ?? null,
          rawLink: "",
          status: "no_link",
          // we don't react on a non-link; hourglass here just means "no react applied".
          reactionApplied: "hourglass",
          createdAt: now,
        },
      }),
    deps.db,
  );
}

/** Target reaction derived from the fan-out counters. */
export type FinalReaction = "check" | "warn" | "x";

/**
 * SEED the expected count — replaces the EARLY close at deposit.
 *
 * The link status is born `received`/⌛ in `openLinkStatus`. When the fan-out
 * finishes (but BEFORE any send terminal), instead of `closeLinkStatusFanout`
 * fixing ✅/⚠️/❌, this function only records how many groups PRODUCED a job
 * (`expectedGroups = r.firedGroups`) and marks `in_progress`/⌛. The real close
 * happens by aggregation at the terminal (`countCampaignTerminal`).
 *
 * `cooldownCycle` anchors the row so the terminal handler can resolve by
 * (campaignId × canonicalProductId × cycle) — every job of the link shares
 * product+cycle. Without it, the terminal can't find the row to count.
 *
 * IMMEDIATE-CLOSE EDGE (nothing to wait for): if `firedGroups === 0` there is NO
 * terminal job coming, so we fix the terminal right here via the current map
 * (`fanoutTransition`): invalid link/no coverage → ❌; all in cooldown → ⚠️.
 * Returns the reaction fixed now (for the edge to apply on WhatsApp) or `null` if
 * the row remains ⌛ awaiting the terminals.
 */
export async function seedLinkStatusCount(
  deps: LinkStatusDeps,
  linkStatusId: string,
  accountId: string,
  r: ProcessLinkResult,
  cycle: bigint | null,
): Promise<FinalReaction | null> {
  const now = (deps.now ?? (() => new Date()))();

  // transient_error keeps ⌛: nothing to seed nor fix (reschedulable).
  if (r.outcome === "transient_error") return null;

  // No group fired → no terminal will come: close now (❌ or ⚠️). We STILL thread
  // product/cycle/targetGroups through so the fully-blocked row carries the fan-out
  // anchor the per-dispatch log needs (it derives `force` rows from these).
  if (r.firedGroups === 0) {
    return closeLinkStatusFanout(deps, linkStatusId, accountId, r, cycle);
  }

  // There are groups with jobs in flight → mark in_progress and seed the expected
  // count + product/cycle + targetGroups for the terminal handler AND the per-
  // dispatch log to match. CAS on hourglass ensures it's seeded only once
  // (idempotent for fan-out replay).
  await withAccount(
    accountId,
    (tx) => tx.$executeRaw`
      UPDATE campaign_link_status
      SET status = 'in_progress'::"LinkStatus",
          expected_groups = ${r.firedGroups},
          terminal_groups = 0,
          delivered_groups = 0,
          canonical_product_id = COALESCE(canonical_product_id, ${r.canonicalProductId ?? null}),
          cooldown_cycle = ${cycle},
          target_groups = ${r.targetGroups},
          updated_at = ${now}
      WHERE id = ${linkStatusId}
        AND applied_reaction = 'hourglass'
    `,
    deps.db,
  );
  return null; // stays ⌛: the terminal closes by aggregation.
}

interface Transition {
  status: "completed" | "partial" | "not_blasted" | "received";
  reaction: "hourglass" | "check" | "warn" | "x";
  reason?: string;
}

/** Transition map (from DESIGN §2). */
export function fanoutTransition(r: ProcessLinkResult): Transition {
  if (r.outcome === "transient_error") {
    // stays ⌛ — the link remains reschedulable.
    return { status: "received", reaction: "hourglass" };
  }
  if (r.outcome === "link_invalid" || r.expectedGroups === 0) {
    return { status: "not_blasted", reaction: "x", reason: "link inválido ou sem cobertura" };
  }
  if (r.firedGroups === r.expectedGroups && r.firedGroups > 0) {
    return { status: "completed", reaction: "check" };
  }
  if (r.firedGroups > 0) {
    return { status: "partial", reaction: "warn", reason: "parte dos grupos disparou" };
  }
  // firedGroups == 0 but there were expected ones (all in cooldown) → ⚠️.
  return { status: "partial", reaction: "warn", reason: "todos os grupos em cooldown" };
}

/**
 * After the fan-out: fixes status/reaction on the link status, MONOTONIC. The
 * UPDATE leaves ⌛ only once (CAS guard applied_reaction='hourglass'), so the first
 * terminal outcome wins and never regresses. Returns the reaction applied now (or
 * `null` if it was already terminal / still ⌛) for the edge to decide the `apply react`.
 */
export async function closeLinkStatusFanout(
  deps: LinkStatusDeps,
  linkStatusId: string,
  accountId: string,
  r: ProcessLinkResult,
  cycle?: bigint | null,
): Promise<FinalReaction | null> {
  const now = (deps.now ?? (() => new Date()))();
  const t = fanoutTransition(r);

  // transient_error keeps ⌛: nothing to fix.
  if (t.reaction === "hourglass") return null;

  return withAccount(
    accountId,
    async (tx) => {
      // ALSO persist product/cycle/targetGroups on the fully-blocked path (the
      // fired path seeds them via `seedLinkStatusCount`). Without this, a fully-
      // cooldown-blocked link would carry NULL anchors and the per-dispatch log
      // could never reach its `force` rows. COALESCE keeps the product if already
      // set (monotonic); cycle/targetGroups only land when supplied (close-now
      // edge of `seedLinkStatusCount`), else leave them untouched.
      const upd = await tx.$executeRaw`
        UPDATE campaign_link_status
        SET status = ${t.status}::"LinkStatus",
            applied_reaction = ${t.reaction}::"ReactionApplied",
            reason = ${t.reason ?? null},
            expected_groups = ${r.expectedGroups},
            terminal_groups = ${r.firedGroups},
            canonical_product_id = COALESCE(canonical_product_id, ${r.canonicalProductId ?? null}),
            cooldown_cycle = COALESCE(${cycle ?? null}, cooldown_cycle),
            target_groups = CASE WHEN cardinality(target_groups) = 0
                                 THEN ${r.targetGroups}
                                 ELSE target_groups END,
            updated_at = ${now}
        WHERE id = ${linkStatusId}
          AND applied_reaction = 'hourglass'
      `;
      // upd === 1 → we fixed it now (return the reaction to apply on WhatsApp).
      // upd === 0 → already terminal (idempotent) or row nonexistent.
      return upd > 0 ? (t.reaction as FinalReaction) : null;
    },
    deps.db,
  );
}
