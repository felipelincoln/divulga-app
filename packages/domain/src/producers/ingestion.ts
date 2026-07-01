// PRODUCERS §5 — INGESTION (the entry group's `onInbound` handler).
//
// Transport edge. Two chips in the SAME entry group must not process the same
// message twice. Order:
//
//   1. Echo-guard: a fromMe msg matching chip_outbound_durable → ignore.
//   2. Extract the Shopee link from the text. No link → silently ignore.
//   3. DURABLE cross-chip DEDUP — ingestion_dedup by
//      (account × entry_group × messageId), ON CONFLICT DO NOTHING → 1 winner.
//   4. Resolve ALL target campaigns by entryGroupJid (loads the snapshots). The
//      entry group is NOT unique → the inbound link fans into EACH campaign.
//   5. PER campaign: open the link status + ⌛ react, fire the pipeline (§1),
//      close the status/reaction (§2) → ✅/⚠️/❌. Each campaign owns its round
//      cursor + link-status; the message itself is processed ONCE.
//   6. Mark ingestion_dedup.delivered_campaign = true if ≥1 campaign processed.
//
// PASTE skips 1–4: the UI calls `processLink` directly (and optionally opens a
// link status without messageId/react). The pipeline (§1) is the same for both
// sources.

import { withAccount } from "@divulga/db";

import { processLink } from "./pipeline.js";
import {
  openLinkStatus,
  recordNoLinkStatus,
  seedLinkStatusCount,
  type FinalReaction,
} from "./link-status.js";
import type {
  CampaignSnapshot,
  InboundMsg,
  PipelineDeps,
} from "./types.js";

/** Shopee BR URL regex (long, slug, affiliate, and shortened s.shopee). */
const SHOPEE_URL_RE =
  /https?:\/\/(?:[a-z0-9-]+\.)*shopee\.com\.br\/[^\s]+|https?:\/\/s\.shopee\.com\.br\/[^\s]+/i;

/** Extracts the 1st Shopee link from the text, or `null`. */
export function extractShopeeLink(text: string): string | null {
  const m = text.match(SHOPEE_URL_RE);
  return m ? m[0] : null;
}

export interface IngestionDeps extends PipelineDeps {
  /**
   * Resolves ALL active campaigns listening on an entry group → full snapshots.
   * The entry group is NOT unique → the inbound link fans into each campaign.
   */
  loadCampaignsByEntryGroup: (
    accountId: string,
    entryGroupJid: string,
  ) => Promise<CampaignSnapshot[]>;
  /**
   * Is the entry group ACTIVE? A disabled entry group is INERT — we ignore the
   * inbound BEFORE the dedup row is written (audit M1: don't burn a dedup row).
   */
  entryGroupActive: (
    accountId: string,
    entryGroupJid: string,
  ) => Promise<boolean>;
  /**
   * Cheap in-memory check: is this group an entry group of ANY active campaign? Used
   * ONLY to gate the NON-LINK path — a non-link message is recorded as activity only
   * when it's in an entry group; ordinary chatter in non-entry groups is dropped
   * without a DB hit. The link path never consults this (it's always processed).
   * Backed by a short-TTL cache in the worker; may lag a campaign change by one TTL.
   */
  isEntryGroup: (accountId: string, entryGroupJid: string) => Promise<boolean>;
  /** applies the react on WhatsApp (best-effort, post-commit). Optional. */
  applyReact?: (msg: InboundMsg, reaction: "hourglass" | FinalReaction) => Promise<void>;
  /** checks the durable echo-guard by messageId. Optional (default: no guard). */
  isEcho?: (chipId: string, messageId: string) => Promise<boolean>;
}

export interface IngestionResult {
  /** why the handler finished. */
  outcome:
    | "ignored_echo"
    | "ignored_no_link"
    | "ignored_duplicate"
    | "ignored_no_campaign"
    | "processed";
  reaction?: FinalReaction | null;
}

/** §5 — handler for an inbound message from the entry group. */
export async function onInbound(
  deps: IngestionDeps,
  m: InboundMsg,
): Promise<IngestionResult> {
  const now = (deps.now ?? (() => new Date()))();

  // 1. Echo-guard.
  if (deps.isEcho && (await deps.isEcho(m.chipId, m.messageId))) {
    return { outcome: "ignored_echo" };
  }

  // 2. Extract the link.
  const rawLink = extractShopeeLink(m.text);
  // A NON-LINK message is only recorded when it lands in an ENTRY GROUP (cheap
  // in-memory gate) — ordinary chatter in other groups is dropped without a DB hit.
  // A message WITH a link always proceeds (the link path is unchanged).
  if (!rawLink && !(await deps.isEntryGroup(m.accountId, m.entryGroupJid))) {
    return { outcome: "ignored_no_link" };
  }

  // 2b. ENTRY-GROUP precheck — a disabled entry group is INERT. Silently ignore
  //     BEFORE the dedup INSERT (audit M1: a disabled group must NOT burn a
  //     dedup row, otherwise re-enabling wouldn't reprocess the same messageId).
  if (!(await deps.entryGroupActive(m.accountId, m.entryGroupJid))) {
    return { outcome: "ignored_no_campaign" };
  }

  // 3. DURABLE cross-chip DEDUP — exactly 1 chip wins.
  const won = await withAccount(
    m.accountId,
    (tx) => tx.$executeRaw`
      INSERT INTO ingestion_dedup
        (account_id, entry_group_jid, message_id, winner_key, delivered_campaign, created_at)
      VALUES (${m.accountId}, ${m.entryGroupJid}, ${m.messageId},
              ${JSON.stringify(m.key)}::jsonb, false, ${now})
      ON CONFLICT (account_id, entry_group_jid, message_id) DO NOTHING
    `,
    deps.db,
  );
  if (won === 0) {
    return { outcome: "ignored_duplicate" };
  }

  // 4. Resolve ALL target campaigns listening on this entry group (NOT unique).
  const campaigns = await deps.loadCampaignsByEntryGroup(m.accountId, m.entryGroupJid);
  if (campaigns.length === 0) {
    return { outcome: "ignored_no_campaign" };
  }

  // 4b. NON-LINK path — record the message as a terminal `no_link` activity row per
  //     campaign (no fan-out, no WhatsApp react), then mark the dedup handoff done.
  if (!rawLink) {
    for (const campaign of campaigns) {
      await recordNoLinkStatus(deps, {
        accountId: m.accountId,
        campaignId: campaign.campaignId,
        messageId: m.messageId,
        key: m.key,
        reactorChipId: m.chipId,
      });
    }
    await withAccount(
      m.accountId,
      (tx) =>
        tx.ingestionDedup.update({
          where: {
            accountId_entryGroupJid_messageId: {
              accountId: m.accountId,
              entryGroupJid: m.entryGroupJid,
              messageId: m.messageId,
            },
          },
          data: { deliveredCampaign: true },
        }),
      deps.db,
    );
    return { outcome: "processed", reaction: null };
  }

  // 5. FAN the inbound link into EACH campaign — each owns its round cursor +
  //    link-status. The message is deduped ONCE (step 3); here we just process
  //    it per campaign. The WhatsApp reaction (a single message-level react) is
  //    derived from the LAST campaign that closed immediately (best-effort —
  //    one react can only express one outcome; the per-campaign UI carries the
  //    full per-campaign status).
  let lastReaction: FinalReaction | null = null;
  await deps.applyReact?.(m, "hourglass");

  for (const campaign of campaigns) {
    const linkStatusId = await openLinkStatus(deps, {
      accountId: m.accountId,
      campaignId: campaign.campaignId,
      messageId: m.messageId,
      key: m.key,
      reactorChipId: m.chipId, // the dedup-winner chip that just applied the ⌛ above
      rawLink,
    });

    const result = await processLink(deps, {
      accountId: m.accountId,
      campaign,
      rawLink,
      linkStatusId,
    });

    // SEED the expected count → status is born `in_progress`/⌛. The real close
    // (✅/⚠️/❌) comes from aggregating the send terminals. EDGE: if nothing
    // fired (0 groups), it closes right here (❌/⚠️) and returns the reaction.
    const reaction = await seedLinkStatusCount(
      deps,
      linkStatusId,
      m.accountId,
      result,
      result.cycle ?? null,
    );
    if (reaction) lastReaction = reaction;
  }

  // Apply a single terminal react if any campaign closed immediately.
  if (lastReaction) await deps.applyReact?.(m, lastReaction);

  // 6. Mark the handoff complete (winner telemetry) — ≥1 campaign processed.
  await withAccount(
    m.accountId,
    (tx) =>
      tx.ingestionDedup.update({
        where: {
          accountId_entryGroupJid_messageId: {
            accountId: m.accountId,
            entryGroupJid: m.entryGroupJid,
            messageId: m.messageId,
          },
        },
        data: { deliveredCampaign: true },
      }),
    deps.db,
  );

  return { outcome: "processed", reaction: lastReaction };
}
