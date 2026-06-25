// PRODUCERS — carregadores do CampanhaSnapshot a partir do banco.
//
// Fiação fina de LEITURA: monta o `CampanhaSnapshot` (template/cupom/variáveis/
// grupos elegíveis/preview/cooldown) que o pipeline consome. Vive aqui (domínio)
// e não na api porque DUAS bordas precisam dele:
//   - a api (colagem manual)         → por `campanhaId`;
//   - o worker (ingestão onInbound)  → por `grupoEntradaJid`.
// Os dois reusam a MESMA montagem (`montarSnapshot`) — sem divergência.

import { withAccount } from "@divulga/db";
import type { PrismaClient, Prisma } from "@divulga/db";
import type { AccountId, GroupId } from "@divulga/queue";

import type { Coupon, VariableLib } from "../assembly/types.js";
import type { CampaignSnapshot } from "./types.js";

/** Linha de campanha já com os includes que a montagem precisa. */
type CampaignWithInclude = Prisma.CampaignGetPayload<{
  include: { template: true; coupon: true; groups: { include: { group: true } } };
}>;

const SNAPSHOT_INCLUDE = {
  template: true,
  coupon: true,
  groups: { include: { group: true } },
} satisfies Prisma.CampaignInclude;

/**
 * Monta o `CampanhaSnapshot` a partir da linha de campanha (com includes) e da
 * conta. Pura LEITURA — sem efeitos. Compartilhada pelos dois carregadores.
 */
async function buildSnapshot(
  tx: Prisma.TransactionClient,
  accountId: string,
  c: CampaignWithInclude,
): Promise<CampaignSnapshot> {
  const account = await tx.account.findUnique({ where: { id: accountId } });
  const cooldownDurationMs =
    c.cooldownDurationOverrideMs ?? account?.cooldownDurationMs ?? 43_200_000;

  // grupos-alvo elegíveis (estado ativo, membership ∈ {ativo,curado}, habilitado).
  const groups: GroupId[] = c.groups
    .filter(
      (cg) =>
        cg.group.state === "active" &&
        cg.group.enabled &&
        (cg.group.membership === "active" || cg.group.membership === "curated"),
    )
    .map((cg) => cg.groupId as GroupId);

  // variáveis da conta (slug → valores).
  const vars = await tx.variable.findMany({
    where: { accountId, state: "active" },
    include: { values: true },
  });
  const variables: VariableLib[] = vars.map((v) => ({
    slug: v.slug.replace(/^\$/, ""),
    values: v.values.map((vv) => vv.value),
  }));

  const coupon: Coupon | null = c.coupon
    ? {
        type: c.coupon.type,
        value: Number(c.coupon.value),
        discountCap: c.coupon.discountCap ? Number(c.coupon.discountCap) : null,
        code: c.coupon.code,
        shopIdRestriction: c.coupon.shopIdRestriction,
        minPurchase: c.coupon.minPurchase ? Number(c.coupon.minPurchase) : null,
        validFrom: c.coupon.validFrom,
        validUntil: c.coupon.validUntil,
        active: c.coupon.status === "active",
      }
    : null;

  const window = c.window as { start: string; end: string } | null;

  return {
    campaignId: c.id,
    accountId: accountId as AccountId,
    groups,
    template: {
      body: c.template?.body ?? "$link_produto",
      version: c.template?.version ?? 1,
    },
    variables,
    coupon,
    preview: {
      title: c.previewTitle,
      description: c.previewDescription,
      image: c.previewImage,
      backgroundColor: c.previewBackgroundColor,
    },
    previewMode: c.previewMode,
    policy:
      window && c.intervalMs != null
        ? {
            window,
            week_days: c.daysOfWeek,
            interval_sec: Math.round(c.intervalMs / 1000),
          }
        : undefined,
    convertAffiliate: c.convertAffiliate,
    cooldownDurationMs,
  } satisfies CampaignSnapshot;
}

/**
 * Carrega o snapshot da campanha do banco por `campanhaId` (rota colagem da api).
 */
export async function loadCampaignSnapshot(
  db: PrismaClient,
  accountId: string,
  campaignId: string,
): Promise<CampaignSnapshot | null> {
  return withAccount(
    accountId,
    async (tx) => {
      const c = await tx.campaign.findUnique({
        where: { id: campaignId },
        include: SNAPSHOT_INCLUDE,
      });
      if (!c) return null;
      return buildSnapshot(tx, accountId, c);
    },
    db,
  );
}

/**
 * Resolve a campanha ATIVA que escuta um grupo de entrada e devolve seu snapshot
 * (rota ingestão `onInbound` do worker). Casa o `grupoEntradaJid`:
 *   - `conta.grupoEntradaJid === grupoEntradaJid` (modelo central de 1 grupo), OU
 *   - `campanha.fonteConfig.grupo_entrada_jid === grupoEntradaJid` (por-campanha).
 * Empate (>1 ativa) → mais recente (determinístico). Nenhuma → null
 * (`onInbound` devolve `ignorado_sem_campanha`).
 */
export async function loadCampaignByEntryGroup(
  db: PrismaClient,
  accountId: string,
  entryGroupJid: string,
): Promise<CampaignSnapshot | null> {
  return withAccount(
    accountId,
    async (tx) => {
      const account = await tx.account.findUnique({
        where: { id: accountId },
        select: { entryGroupJid: true },
      });
      const central = account?.entryGroupJid === entryGroupJid;

      // Campanhas ativas com fonte=grupo_entrada (ordenadas mais-recente-primeiro
      // p/ desempate determinístico).
      const candidates = await tx.campaign.findMany({
        where: {
          accountId,
          status: "active",
          state: "active",
          source: "entry_group",
        },
        include: SNAPSHOT_INCLUDE,
        orderBy: { createdAt: "desc" },
      });

      const target = candidates.find((c) => {
        // modelo central: a conta tem 1 grupo de entrada → qualquer campanha ativa casa.
        if (central) return true;
        // por-campanha: fonteConfig.grupo_entrada_jid casa o jid.
        const cfg = c.sourceConfig as { entry_group_jid?: string } | null;
        return cfg?.entry_group_jid === entryGroupJid;
      });
      if (!target) return null;

      return buildSnapshot(tx, accountId, target);
    },
    db,
  );
}
