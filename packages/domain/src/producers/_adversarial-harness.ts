// SHARED harness for the producers' adversarial tests.
//
// NOT a *.test.ts (no `it`) — just fixtures/helpers reused by
// campanha/disparo/ingestao/relay.adversarial.test.ts. Runs against the real
// Postgres (DATABASE_URL) like the package's other integration tests; the
// vitest.config serializes the files (fileParallelism:false, singleFork) so each
// suite has the database to itself.

import { randomUUID } from "node:crypto";

import { prisma, withAccount, DEFAULT_ACCOUNT } from "@divulga/db";
import type { AccountId, GroupId } from "@divulga/queue";
import { createShopeeFromEnv } from "@divulga/shopee";

import type { CampaignSnapshot, PipelineDeps } from "./types.js";

export const ACCOUNT = DEFAULT_ACCOUNT;
export { prisma, withAccount };

// REAL-ONLY: the Shopee client is the real one (built from the environment). The
// fake was removed — the adversarial tests exercise the pipeline with the real client.
export const shopee = createShopeeFromEnv();

/** Mutable injectable clock (each suite reassigns it in beforeEach). */
export const clockBox = { now: new Date("2026-06-24T12:00:00.000Z") };
export const clock = (): Date => clockBox.now;

export function deps(): PipelineDeps {
  return { shopee, db: prisma, now: clock };
}

export async function ensureAccount(): Promise<void> {
  await prisma.account.upsert({
    where: { id: ACCOUNT },
    update: {},
    create: { id: ACCOUNT, name: "Conta adversarial" },
  });
}

export async function createGroup(): Promise<GroupId> {
  const id = randomUUID();
  await withAccount(ACCOUNT, (tx) =>
    tx.group.create({ data: { id, accountId: ACCOUNT, jid: `${id}@g.us`, subject: "raia" } }),
  );
  return id as GroupId;
}

/** Minimal campaign snapshot (no policy → straight pass-through at gating). */
export async function criarCampanha(
  groups: GroupId[],
  over: Partial<CampaignSnapshot> = {},
): Promise<CampaignSnapshot> {
  const campaignId = randomUUID();
  await withAccount(ACCOUNT, async (tx) => {
    await tx.campaign.create({
      data: {
        id: campaignId,
        accountId: ACCOUNT,
        name: "campanha adversarial",
        templateBody: "$nome_produto $link_produto",
        window: { start: "00:00", end: "24:00" },
        intervalMs: 1000,
        daysOfWeek: [],
      },
    });
    for (const groupId of groups) {
      await tx.campaignGroup.create({ data: { campaignId, groupId } });
    }
  });
  return {
    campaignId,
    accountId: ACCOUNT as AccountId,
    groups,
    templateBody: "$nome_produto $link_produto",
    variables: [],
    coupon: null,
    preview: { title: true, description: true, image: "original", backgroundColor: "#ffffff" },
    previewMode: "card",
    timezone: "America/Sao_Paulo",
    convertAffiliate: false,
    cooldownDurationMs: 43_200_000, // 12h
    ...over,
  };
}

/** Valid long Shopee BR link (distinct canonical pair per shop/item). */
export function linkValido(shop = 123, item = 456): string {
  return `https://shopee.com.br/product/${shop}/${item}`;
}

/** Cleans all tables touched by the producers (FK-safe order). */
export async function cleanup(): Promise<void> {
  // affiliate_link_cache (cross-account, no RLS) has an FK to campaign → delete it
  // BEFORE deleting campaign (otherwise FK link_afiliado_cache_campanha_id_fkey).
  await prisma.affiliateLinkCache.deleteMany({});
  await withAccount(ACCOUNT, async (tx) => {
    await tx.outbox.deleteMany({});
    await tx.cooldownReservation.deleteMany({});
    await tx.jobTombstone.deleteMany({});
    await tx.job.deleteMany({});
    await tx.blastGroup.deleteMany({});
    await tx.blast.deleteMany({});
    await tx.campaignLinkStatus.deleteMany({});
    await tx.ingestionDedup.deleteMany({});
    await tx.campaignGroup.deleteMany({});
    await tx.campaign.deleteMany({});
    await tx.resolutionCache.deleteMany({});
    await tx.subidMap.deleteMany({});
    await tx.group.deleteMany({});
  });
  await prisma.canonicalProduct.deleteMany({});
}
