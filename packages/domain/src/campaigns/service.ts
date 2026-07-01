// CAMPAIGN STORE — the single OWNER of the campaign + campaign_group + campaign_coupon
// tables (record lifecycle + read), mirroring chips/store.ts, groups/service.ts and
// router/crud.ts (InviteLinkStore). The tRPC router is a THIN caller; the producer
// runtime READS campaigns through this module's read fns. The RUNTIME engine
// (producers/assembly/schedule) is a SEPARATE concern — this owns the record, not the
// fan-out.
//
// Scheduling: `window` is OPTIONAL (null = 24/7) and may cross midnight (start > end →
// overnight). `intervalMs` is canonical; `intervalUnit` is the user's display choice.

import type { PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount, Prisma } from "@divulga/db";
import { isGroupActive } from "@divulga/contracts";

export type IntervalUnit = "seconds" | "minutes";
export interface ScheduleWindowInput {
  start: string;
  end: string;
}

export interface PreviewInput {
  title?: boolean;
  description?: boolean;
  image?: "original" | "landscape";
  backgroundColor?: string;
  mode?: "card" | "media";
}

export interface CreateCampaignInput {
  name: string;
  templateBody: string;
  templateValidated?: boolean;
  /** The eligible coupon ids (spec 8). Replaces the set when provided. */
  couponIds?: string[];
  targetGroupIds?: string[];
  /** null/undefined = 24/7. May cross midnight (start > end). */
  window?: ScheduleWindowInput | null;
  daysOfWeek?: number[];
  intervalMs: number;
  intervalUnit?: IntervalUnit;
  entryGroupJid?: string;
  convertAffiliate?: boolean;
  preview?: PreviewInput;
}

export interface UpdateCampaignInput extends Partial<CreateCampaignInput> {
  id: string;
}

/** Domain error → the router maps it to a TRPCError (keeps API types out of the store). */
export class CampaignError extends Error {
  constructor(public code: "shopee_inactive" | "entry_group_disabled" | "not_found", message: string) {
    super(message);
    this.name = "CampaignError";
  }
}

// ── Preview flatten (the table stores the preview config as flat columns) ──────
function previewFields(p?: PreviewInput) {
  if (!p) return {};
  return {
    ...(p.title !== undefined && { previewTitle: p.title }),
    ...(p.description !== undefined && { previewDescription: p.description }),
    ...(p.image !== undefined && { previewImage: p.image }),
    ...(p.backgroundColor !== undefined && { previewBackgroundColor: p.backgroundColor }),
    ...(p.mode !== undefined && { previewMode: p.mode }),
  };
}

// ── Guards (validation reads) ─────────────────────────────────────────────────

/** convert-affiliate REQUIRES a health-checked Shopee key (state==='active'). */
async function assertShopeeActive(accountId: string, client: PrismaClient): Promise<void> {
  const key = await withAccount(
    accountId,
    (tx) =>
      tx.accountShopeeKey.findFirst({
        where: { accountId },
        orderBy: { createdAt: "desc" },
        select: { state: true },
      }),
    client,
  );
  if (!key || key.state !== "active") {
    throw new CampaignError(
      "shopee_inactive",
      "Cadastre e valide suas credenciais Shopee para converter afiliado",
    );
  }
}

/** A disabled entry group is INERT (no ingestion) — reject setting it as entry. */
async function assertEntryGroupActive(
  accountId: string,
  client: PrismaClient,
  entryGroupJid: string,
): Promise<void> {
  const grp = await withAccount(
    accountId,
    (tx) =>
      tx.group.findUnique({
        where: { accountId_jid: { accountId, jid: entryGroupJid } },
        select: { state: true },
      }),
    client,
  );
  if (grp && !isGroupActive(grp.state)) {
    throw new CampaignError("entry_group_disabled", "grupo de entrada desabilitado");
  }
}

// jsonb {start,end} | SQL NULL (24/7). Prisma.DbNull = a real SQL NULL.
function windowValue(w: ScheduleWindowInput | null | undefined) {
  return w ? (w as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
}

// ── READ ──────────────────────────────────────────────────────────────────────

/** Non-archived campaigns, newest first, keyset-paginated. */
export async function listCampaigns(
  accountId: string,
  opts: { status?: "draft" | "active" | "paused" | "archived"; cursor?: string; limit?: number } = {},
  client: PrismaClient = prismaSingleton,
) {
  const limit = opts.limit ?? 50;
  return withAccount(
    accountId,
    async (tx) => {
      const rows = await tx.campaign.findMany({
        where: {
          accountId,
          state: { not: "archived" },
          ...(opts.status ? { status: opts.status } : {}),
        },
        // the card shows the exit groups (avatars) + eligible coupons (badges) + counts.
        include: {
          _count: { select: { groups: true, coupons: true } },
          groups: { include: { group: { select: { id: true, subject: true } } } },
          coupons: { include: { coupon: { select: { id: true, name: true } } } },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
      });
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;

      // entry group is a loose jid reference (no FK) — resolve the page's jids in one
      // query and attach {id, subject} so the card can render its avatar.
      const jids = [
        ...new Set(page.map((c) => c.entryGroupJid).filter((j): j is string => !!j)),
      ];
      const entryGroups = jids.length
        ? await tx.group.findMany({
            where: { accountId, jid: { in: jids } },
            select: { id: true, subject: true, jid: true },
          })
        : [];
      const byJid = new Map(entryGroups.map((g) => [g.jid, { id: g.id, subject: g.subject }]));
      const items = page.map((c) => ({
        ...c,
        entryGroup: c.entryGroupJid ? (byJid.get(c.entryGroupJid) ?? null) : null,
      }));
      return { items, nextCursor: hasMore ? page[page.length - 1]!.id : undefined };
    },
    client,
  );
}

/** A campaign with its target groups + eligible coupon ids. null when missing. */
export function getCampaign(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
) {
  return withAccount(
    accountId,
    (tx) =>
      tx.campaign.findUnique({
        where: { id },
        include: {
          groups: true,
          // only the still-ACTIVE eligible coupons (so the edit form doesn't silently
          // re-attach an archived coupon on save).
          coupons: {
            where: { coupon: { archivedAt: null } },
            select: { couponId: true },
          },
        },
      }),
    client,
  );
}

/** The cadence/gate fields the estimate (nextDispatches) needs + the account tz. */
export function campaignForEstimate(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
) {
  return withAccount(
    accountId,
    (tx) =>
      tx.campaign.findUnique({
        where: { id },
        select: {
          window: true,
          daysOfWeek: true,
          intervalMs: true,
          nextAllowedAt: true,
          account: { select: { timezone: true } },
        },
      }),
    client,
  );
}

// ── WRITE (record lifecycle) ───────────────────────────────────────────────────

/** Creates a campaign (+ its target-group set + eligible coupon set). Validates the
 *  convert-affiliate Shopee gate + the entry-group state first. */
export async function createCampaign(
  accountId: string,
  input: CreateCampaignInput,
  client: PrismaClient = prismaSingleton,
) {
  if (input.convertAffiliate === true) await assertShopeeActive(accountId, client);
  if (input.entryGroupJid) await assertEntryGroupActive(accountId, client, input.entryGroupJid);

  return withAccount(
    accountId,
    (tx) =>
      tx.campaign.create({
        data: {
          accountId,
          name: input.name,
          templateBody: input.templateBody,
          templateValidated: input.templateValidated ?? false,
          window: windowValue(input.window),
          daysOfWeek: input.daysOfWeek ?? [],
          intervalMs: input.intervalMs,
          ...(input.intervalUnit !== undefined && { intervalUnit: input.intervalUnit }),
          entryGroupJid: input.entryGroupJid,
          convertAffiliate: input.convertAffiliate ?? false,
          ...previewFields(input.preview),
          ...(input.targetGroupIds && input.targetGroupIds.length > 0
            ? { groups: { create: input.targetGroupIds.map((groupId) => ({ groupId })) } }
            : {}),
          ...(input.couponIds && input.couponIds.length > 0
            ? { coupons: { create: input.couponIds.map((couponId) => ({ couponId, accountId })) } }
            : {}),
        },
      }),
    client,
  );
}

/** Edits a campaign: replaces the target-group + coupon sets when provided, applies
 *  the field patch, and re-anchors the GCRA gate on a cadence (window/interval/days)
 *  change so the pending queue picks up the new schedule. */
export async function updateCampaign(
  accountId: string,
  input: UpdateCampaignInput,
  client: PrismaClient = prismaSingleton,
) {
  const { id, targetGroupIds, couponIds, preview, ...rest } = input;

  if (rest.convertAffiliate === true) await assertShopeeActive(accountId, client);
  if (rest.entryGroupJid) await assertEntryGroupActive(accountId, client, rest.entryGroupJid);

  return withAccount(
    accountId,
    async (tx) => {
      const current = await tx.campaign.findUnique({
        where: { id },
        select: { window: true, intervalMs: true, daysOfWeek: true },
      });
      if (!current) throw new CampaignError("not_found", "campanha não encontrada");

      // Replace the target-group set if provided.
      if (targetGroupIds) {
        await tx.campaignGroup.deleteMany({ where: { campaignId: id } });
        if (targetGroupIds.length > 0) {
          await tx.campaignGroup.createMany({
            data: targetGroupIds.map((groupId) => ({ campaignId: id, groupId })),
          });
        }
      }
      // Replace the eligible coupon set if provided.
      if (couponIds) {
        await tx.campaignCoupon.deleteMany({ where: { campaignId: id } });
        if (couponIds.length > 0) {
          await tx.campaignCoupon.createMany({
            data: couponIds.map((couponId) => ({ campaignId: id, couponId, accountId })),
          });
        }
      }

      const updated = await tx.campaign.update({
        where: { id },
        data: {
          ...(rest.name !== undefined && { name: rest.name }),
          ...(rest.templateBody !== undefined && { templateBody: rest.templateBody }),
          ...(rest.templateValidated !== undefined && { templateValidated: rest.templateValidated }),
          ...(rest.window !== undefined && { window: windowValue(rest.window) }),
          ...(rest.daysOfWeek !== undefined && { daysOfWeek: rest.daysOfWeek }),
          ...(rest.intervalMs !== undefined && { intervalMs: rest.intervalMs }),
          ...(rest.intervalUnit !== undefined && { intervalUnit: rest.intervalUnit }),
          ...(rest.entryGroupJid !== undefined && { entryGroupJid: rest.entryGroupJid }),
          ...(rest.convertAffiliate !== undefined && { convertAffiliate: rest.convertAffiliate }),
          ...previewFields(preview),
        },
      });

      // CADENCE change → re-anchor the gate (PASSO 1 re-opens under the new policy).
      const cadenceChanged =
        (rest.window !== undefined &&
          JSON.stringify(rest.window ?? null) !== JSON.stringify(current.window ?? null)) ||
        (rest.intervalMs !== undefined && rest.intervalMs !== current.intervalMs) ||
        (rest.daysOfWeek !== undefined &&
          JSON.stringify([...rest.daysOfWeek].sort()) !==
            JSON.stringify([...current.daysOfWeek].sort()));
      if (cadenceChanged) {
        await tx.campaign.update({
          where: { id },
          data: { nextAllowedAt: null, currentRoundKey: null },
        });
      }
      return updated;
    },
    client,
  );
}

/** Production status: pause (status=paused) / resume (status=active). */
export function pauseCampaign(accountId: string, id: string, client: PrismaClient = prismaSingleton) {
  return withAccount(
    accountId,
    (tx) => tx.campaign.update({ where: { id }, data: { status: "paused" } }),
    client,
  );
}
export function resumeCampaign(accountId: string, id: string, client: PrismaClient = prismaSingleton) {
  return withAccount(
    accountId,
    (tx) => tx.campaign.update({ where: { id }, data: { status: "active" } }),
    client,
  );
}

/** DELETE = archive (soft; never hard-delete). */
export function archiveCampaign(accountId: string, id: string, client: PrismaClient = prismaSingleton) {
  return withAccount(
    accountId,
    (tx) =>
      tx.campaign.update({
        where: { id },
        data: { state: "archived", status: "archived", archivedAt: new Date() },
      }),
    client,
  );
}
