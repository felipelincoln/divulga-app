// @divulga/api — ACIONADORES dos producers (colagem de campanha + disparo rápido).
//
// Fiação fina: carrega o CampanhaSnapshot do banco e delega a LÓGICA aos
// producers de @divulga/domain. A API NÃO reimplementa nada — só monta o
// snapshot (template/cupom/variáveis/grupos elegíveis) e chama processarLink /
// dispararRapido. O envio real sai pela outbox → relay → fila.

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
 * Carrega o snapshot da campanha do banco: grupos-alvo ELEGÍVEIS (estado ativo,
 * membership ∈ {ativo,curado}, habilitado), template, variáveis, cupom, preview
 * e duração de cooldown (override da campanha ?? conta). A montagem mora em
 * @divulga/domain (producers/snapshot) — reusada pela ingestão do worker.
 */
export function loadCampaignSnapshot(
  accountId: string,
  campaignId: string,
): Promise<CampaignSnapshot | null> {
  return loadCampaignSnapshotDb(prisma, accountId, campaignId);
}

/**
 * Wrapper de click-tracking (/r/) do ambiente. `undefined` se o env não estiver
 * setado → o pipeline degrada p/ link cru (embrulharParaTracking é no-op). MESMA
 * fiação do worker (pipelineDepsDaConta) p/ que colagem/disparo embrulhem igual.
 */
function wrapperFromEnv() {
  const baseUrl = process.env.REDIRECT_BASE_URL;
  if (!baseUrl) return undefined;
  return createWrapperPort({ db: prisma, baseUrl });
}

/** Deps default dos producers — Shopee REAL (construído do ambiente). */
export function defaultDeps(shopee: ShopeeClient = createShopeeFromEnv()): PipelineDeps {
  return { shopee, db: prisma, wrapper: wrapperFromEnv() };
}

/**
 * Deps dos producers JÁ com as chaves DA CONTA (C7): resolve o ShopeeClient
 * por-conta (decifra o appSecret na borda; memoizado). Com chaves ativas,
 * `deps.shopee.conta` fica exposto → a colagem com `converterAfiliado` gera link
 * real. Sem chaves → fachada só-central (genérico).
 */
export async function defaultDepsForAccount(accountId: string): Promise<PipelineDeps> {
  return { shopee: await shopeeForAccount(accountId), db: prisma, wrapper: wrapperFromEnv() };
}

/**
 * Rota CAMPANHA via COLAGEM: a UI cola 1 link → resolve/reserva/monta/grava por
 * grupo. (Sem onInbound/dedup de wire; o pipeline é o mesmo da ingestão.)
 * Resolve as deps por-conta (chaves Shopee da conta) ANTES de processar.
 *
 * A3 — ABRE o campanha_link_status (log por link): `abrirLinkStatus` cria a linha
 * ⌛ recebido ANTES do pipeline e `semearContagemLinkStatus` semeia a contagem
 * esperada DEPOIS (ou fecha já ❌/⚠️ quando nada disparou). Antes, só a ingestão
 * (grupo de entrada) abria o log; a colagem ficava fora do registro. Sem
 * messageId/key reais (colagem não vem do wire), usamos placeholders sintéticos —
 * a reação no zap é só p/ a fonte=grupo_entrada (a colagem mostra status na UI).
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
    throw new Error(`campanha ${campaignId} não encontrada`);
  }

  // A3 — abre a linha de log ⌛ ANTES de processar (colagem não tem msg de wire).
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

  // A3 — semeia a contagem esperada (em_andamento) ou fecha já quando nada saiu
  // (❌ link inválido/sem cobertura · ⚠️ tudo em cooldown). O fechamento por
  // entrega real é agregado pelo feedback de campanha no terminal.
  await seedLinkStatusCount({ db: prisma }, linkStatusId, accountId, r, r.cycle ?? null);

  return r;
}

/** Rota DISPARO RÁPIDO: msg crua + grupos ad-hoc (passagem-livre). */
export async function triggerQuickBlast(
  e: QuickBlastInput,
  deps?: PipelineDeps,
): Promise<{ accepted: number }> {
  const d = deps ?? (await defaultDepsForAccount(e.accountId as string));
  return blastQuick(d, e);
}

// ── CONTROLES §1 — FORÇAR (resolve+monta na borda; delega ao domínio forcar) ──

export interface ForceLinkInput {
  accountId: string;
  campaignId: string;
  rawLink: string;
  /** subconjunto de grupos-alvo (ausente = todos os alvos elegíveis). */
  groupIds?: readonly string[];
  /** idempotency-key da AÇÃO de forçar (header) — deriva o forcado_seq. */
  idempotencyKey: string;
  /** quem forçou (auditoria). */
  who: string;
}

export interface ForceItem {
  groupId: string;
  result: "forcado" | "bloqueado";
  jobId?: string;
  alreadyExisted?: boolean;
  reason?: "original_em_voo";
}

export type ForceLinkResult =
  | { outcome: "link_invalido" | "erro_transitorio" }
  | {
      outcome: "resolvido";
      canonicalProductId: string;
      forced: number;
      blocked: number;
      items: ForceItem[];
    };

/**
 * Acionador de FORÇAR: resolve o link→produto e monta o `post` por grupo
 * (`prepararPostsCampanha`, que reusa o pipeline testado), depois delega CADA
 * (produto × grupo) ao domínio `forcar` — que cuida da reserva forçada
 * (forcado_seq), do bloqueio-por-original-em-voo, da auditoria e da gravação
 * pedido+outbox numa TX. O relay deposita os pedidos forçados na fila.
 *
 * Idempotente por idempotency_key (mesma chave p/ todos os grupos do clique;
 * o domínio dedup por acao_forcar). A política de disparo da campanha viaja no
 * pedido forçado (mesmas janelas/intervalo); rate_key = grupo (como a campanha).
 */
export async function forceLink(e: ForceLinkInput): Promise<ForceLinkResult> {
  const deps = await defaultDepsForAccount(e.accountId);
  const campaign = await loadCampaignSnapshot(e.accountId, e.campaignId);
  if (!campaign) throw new Error(`campanha ${e.campaignId} não encontrada`);

  const prep = await prepareCampaignPosts(
    deps,
    { accountId: e.accountId as AccountId, campaign, rawLink: e.rawLink },
    e.groupIds,
  );
  if (prep.outcome !== "resolvido") return { outcome: prep.outcome };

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
        // idempotency-key por (clique × grupo): a derivação do forcado_seq tem de
        // ser ÚNICA por grupo (senão dois grupos colidiriam na auditoria por
        // (conta × idempotency_key)). Mantém idempotência do clique inteiro.
        idempotencyKey: `${e.idempotencyKey}:${p.groupId}`,
        who: e.who,
        post: p.post,
        templateVersion: p.templateVersion,
        rateKey: p.rateKey,
        ...(blastPolicy ? { blastPolicy } : {}),
        cooldownDurationMs: campaign.cooldownDurationMs,
      },
    );
    if (r.result === "forcado") {
      forced++;
      items.push({ groupId: p.groupId, result: "forcado", jobId: r.jobId, alreadyExisted: r.alreadyExisted });
    } else {
      blocked++;
      items.push({ groupId: p.groupId, result: "bloqueado", reason: r.reason });
    }
  }

  return { outcome: "resolvido", canonicalProductId: prep.canonicalProductId, forced, blocked, items };
}

// ── CONTROLES §2 — REVERTER (hooks vivos via runtime da orquestração) ────────

/**
 * Monta as `ReverterDeps` p/ os routers (campanhas/disparo). No ALL-IN-ONE a
 * orquestração publicou `{ fila, registry }` por conta em `runtimeControlesDaConta`
 * → o reverter cancela pendentes de VERDADE (fila.cancelar) e revoga enviados pelo
 * transporte VIVO do chip que despachou (transportePorChip). No deploy SPLIT (api/
 * workers separados) o runtime fica null NESTE processo e caímos p/ stubs
 * conservadores no-op: cancelar=∅ + transporte=null → tudo "nao_acionavel", sem
 * efeito destrutivo. O revoke cross-process é // WIRE-PROD (infra depois).
 *
 * `jidDoGrupo` é sempre real (lookup local em Grupo.jid). `notif` vem do ctx.
 */
export function revertDeps(ctx: Context): RevertDeps {
  const rt = controlsRuntimeForAccount(ctx.accountId);
  return {
    db: ctx.db,
    queue: rt
      ? rt.queue
      : {
          // SPLIT: sem fila viva neste processo → nada a cancelar (// WIRE-PROD).
          async cancel(_contaId: string, _alvo: Cancellation) {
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
