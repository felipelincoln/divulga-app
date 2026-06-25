// Harness COMPARTILHADO dos testes adversariais dos producers.
//
// NÃO é um *.test.ts (sem `it`) — só fixtures/helpers reusados por
// campanha/disparo/ingestao/relay.adversarial.test.ts. Roda contra o Postgres
// real (DATABASE_URL) como os demais testes de integração do pacote; o
// vitest.config serializa os arquivos (fileParallelism:false, singleFork) p/ que
// cada suíte tenha o banco só p/ si.

import { randomUUID } from "node:crypto";

import { prisma, withAccount, DEFAULT_ACCOUNT } from "@divulga/db";
import type { AccountId, GroupId } from "@divulga/queue";
import { createShopeeFromEnv } from "@divulga/shopee";

import type { CampaignSnapshot, PipelineDeps } from "./types.js";

export const ACCOUNT = DEFAULT_ACCOUNT;
export { prisma, withAccount };

// REAL-ONLY: o cliente Shopee é o real (construído do ambiente). O fake foi
// removido — os testes adversariais exercem o pipeline com o cliente real.
export const shopee = createShopeeFromEnv();

/** Relógio injetável mutável (cada suíte reatribui em beforeEach). */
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

/** Snapshot de campanha mínimo (sem política → passagem direta no gating). */
export async function criarCampanha(
  groups: GroupId[],
  over: Partial<CampaignSnapshot> = {},
): Promise<CampaignSnapshot> {
  const campaignId = randomUUID();
  await withAccount(ACCOUNT, async (tx) => {
    await tx.campaign.create({
      data: { id: campaignId, accountId: ACCOUNT, name: "campanha adversarial", daysOfWeek: [] },
    });
    for (const groupId of groups) {
      await tx.campaignGroup.create({ data: { campaignId, groupId } });
    }
  });
  return {
    campaignId,
    accountId: ACCOUNT as AccountId,
    groups,
    template: { body: "$nome_produto $link_produto", version: 1 },
    variables: [],
    coupon: null,
    preview: { title: true, description: true, image: "original", backgroundColor: "#ffffff" },
    previewMode: "card",
    convertAffiliate: false,
    cooldownDurationMs: 43_200_000, // 12h
    ...over,
  };
}

/** Link Shopee BR longo válido (par canônico distinto por shop/item). */
export function linkValido(shop = 123, item = 456): string {
  return `https://shopee.com.br/product/${shop}/${item}`;
}

/** Limpa todas as tabelas tocadas pelos producers (ordem FK-segura). */
export async function cleanup(): Promise<void> {
  // link_afiliado_cache (cross-conta, sem RLS) tem FK p/ campanha → apaga ANTES
  // de deletar campanha (senão FK link_afiliado_cache_campanha_id_fkey).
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
