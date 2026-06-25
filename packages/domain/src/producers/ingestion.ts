// PRODUCERS §5 — INGESTION (the entry group's `onInbound` handler).
//
// Transport edge. Two chips in the SAME entry group must not process the same
// message twice. Order:
//
//   1. Echo-guard: a fromMe msg matching chip_outbound_durable → ignore.
//   2. Extract the Shopee link from the text. No link → silently ignore.
//   3. DURABLE cross-chip DEDUP — ingestion_dedup by
//      (account × entry_group × messageId), ON CONFLICT DO NOTHING → 1 winner.
//   4. Resolve the target campaign by entryGroupJid (loads the snapshot).
//   5. Open the link status + ⌛ react.
//   6. Fire the pipeline (§1).
//   7. Close the status/reaction (§2) → ✅/⚠️/❌.
//   8. Mark ingestion_dedup.delivered_campaign = true.
//
// PASTE skips 1–4: the UI calls `processLink` directly (and optionally opens a
// link status without messageId/react). The pipeline (§1) is the same for both
// sources.

import { withAccount } from "@divulga/db";

import { processLink } from "./pipeline.js";
import {
  openLinkStatus,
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
  /** resolves the campaign listening on an entry group → full snapshot. */
  loadCampaignByEntryGroup: (
    accountId: string,
    entryGroupJid: string,
  ) => Promise<CampaignSnapshot | null>;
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
  if (!rawLink) {
    return { outcome: "ignored_no_link" };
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

  // 4. Resolve the target campaign.
  const campaign = await deps.loadCampaignByEntryGroup(m.accountId, m.entryGroupJid);
  if (!campaign) {
    return { outcome: "ignored_no_campaign" };
  }

  // 5. Open the link status + ⌛ react.
  const linkStatusId = await openLinkStatus(deps, {
    accountId: m.accountId,
    campaignId: campaign.campaignId,
    messageId: m.messageId,
    key: m.key,
    rawLink,
  });
  await deps.applyReact?.(m, "hourglass");

  // 6. Pipeline (§1).
  const result = await processLink(deps, {
    accountId: m.accountId,
    campaign,
    rawLink,
    linkStatusId,
  });

  // 7. SEED the expected count → status is born `in_progress`/⌛. The real close
  //    (✅/⚠️/❌) comes from aggregating the send terminals
  //    (countCampaignTerminal in the runtime handler). EDGE: if nothing fired
  //    (0 groups), close it right here (❌/⚠️) and return the reaction for the react.
  const reaction = await seedLinkStatusCount(
    deps,
    linkStatusId,
    m.accountId,
    result,
    result.cycle ?? null,
  );
  if (reaction) await deps.applyReact?.(m, reaction);

  // 8. Mark the handoff complete (winner telemetry).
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

  return { outcome: "processed", reaction };
}
