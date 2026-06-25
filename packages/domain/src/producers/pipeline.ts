// PRODUCERS §1 — PIPELINE de 1 link (compartilhado: ingestão ↔ colagem).
//
// Núcleo reutilizado por ambas as fontes (CampanhaFonte.grupo_entrada e
// .colagem). Ordem das operações:
//
//   A. RESOLVER (rede; cache-first, fora de TX) — 3 desfechos da Shopee.
//   B. DEDUP por PRODUTO CANÔNICO — emerge das reservas por (produto×grupo×ciclo).
//   C. SELECIONAR grupos-alvo elegíveis (já filtrados no snapshot).
//   D. Por grupo, numa ÚNICA TX withConta: RESERVA → MONTA → PEDIDO+OUTBOX.
//
// Invariantes:
//  - reserva + gravação do pedido na MESMA TX ⇒ nunca reserva-fantasma nem
//    pedido-sem-reserva; se a montagem lança, o rollback inclui a reserva.
//  - id_pedido determinístico ⇒ replay/double-click são no-op (a fila faz upsert
//    idempotente + tombstone-check; aqui a outbox usa skipDuplicates).
//  - o pedido NÃO vai à fila aqui — só à outbox; o RELAY (§4) o deposita.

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
import type { CanonicalProduct as ShopeeProduto } from "@divulga/shopee";
import type { Job } from "@divulga/contracts";

import { NOTIF_NOOP } from "../notificacoes/port.js";
import { buildPost } from "../montagem/montar.js";
import type { CanonicalProduct as MontagemProduto } from "../montagem/tipos.js";
import { cooldownCycle, campaignJobId } from "./ids.js";
import type {
  PipelineDeps,
  ProcessLinkInput,
  ProcessLinkResult,
} from "./tipos.js";

/** subId Shopee aceita só alfanum, ≤50 — derivamos um namespace seguro do id. */
function safeSubId(id: string): string {
  return id.replace(/[^A-Za-z0-9]/g, "").slice(0, 50) || "x";
}

/** Traduz o produto canônico da Shopee p/ o produto da montagem (pura). */
function toAssembly(prod: ShopeeProduto): MontagemProduto {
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
 * Resolve o link (cache-first) e devolve o produto canônico + id, ou um desfecho
 * de borda. Roda FORA de qualquer TX de grupo (faz rede).
 */
async function resolve(
  deps: PipelineDeps,
  accountId: string,
  rawLink: string,
): Promise<
  | { ok: true; canonicalProductId: string; product: ShopeeProduto }
  | { ok: false; outcome: "link_invalido" | "erro_transitorio" }
> {
  const now = (deps.now ?? (() => new Date()))();

  // A.1 — cache HIT recente?
  const cache = await readResolution(accountId, rawLink, deps.db);
  if (cache) {
    if (cache.outcome === "invalido_definitivo") {
      return { ok: false, outcome: "link_invalido" };
    }
    if (cache.outcome === "falha_transitoria") {
      return { ok: false, outcome: "erro_transitorio" };
    }
    // resolvido: precisamos do produto p/ montar. Mesmo com HIT, re-resolvemos
    // p/ o snapshot do produto (barato no fake; no real o produto_canonico já
    // tem o dado). Aqui resolvemos via central — o cache cobre a decisão.
  }

  // A.2 — miss/resolvido: resolve via chave central (3 desfechos).
  const desf = await deps.shopee.central.resolve(rawLink, accountId);

  if (desf.type === "invalido_definitivo") {
    await saveResolution(accountId, rawLink, { outcome: "invalido_definitivo" }, deps.db);
    return { ok: false, outcome: "link_invalido" };
  }
  if (desf.type === "falha_transitoria") {
    await saveResolution(
      accountId,
      rawLink,
      {
        outcome: "falha_transitoria",
        attempts: (cache?.attempts ?? 0) + 1,
        nextAttemptAt: new Date(now.getTime() + 60_000),
      },
      deps.db,
    );
    return { ok: false, outcome: "erro_transitorio" };
  }

  // resolvido → get-or-create do produto canônico (cross-conta, sem RLS).
  const { id: canonicalProductId } = await getOrCreateCanonicalProduct(desf.product, deps.db);
  await saveResolution(
    accountId,
    rawLink,
    { outcome: "resolvido", canonicalProductId },
    deps.db,
  );
  return { ok: true, canonicalProductId, product: desf.product };
}

/**
 * CLICK-TRACKING: embrulha o link REAL (genérico/afiliado) no redirect_wrapper
 * e devolve a URL curta `/r/:batch/:grupo/:token` — é ela que vai no post (o
 * redirector 302 pro real e conta o clique). Get-or-create idempotente por
 * (campanha×grupo). Sem `deps.wrapper` (default), devolve o link cru inalterado
 * (degradação graciosa). batch_id = campanha_id (metricas.md §atribuição).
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
    // chave POR PRODUTO: cada produto da campanha tem seu wrapper (destino/slug).
    canonicalProductId,
    destination: realLink,
  });
}

/**
 * Gera o link do post para um grupo: afiliado (se a campanha converte E há
 * chaves da conta) ou genérico reconstruído do par canônico (NUNCA o originUrl
 * colado). O link real é então EMBRULHADO no redirect_wrapper p/ click-tracking
 * (a URL `/r/` é o que vai no post). Faz rede no MISS — roda ANTES da TX do
 * grupo (o cache + o get-or-create do wrapper cobrem o replay).
 */
async function groupLink(
  deps: PipelineDeps,
  e: ProcessLinkInput,
  canonicalProductId: string,
  product: ShopeeProduto,
  groupId: string,
): Promise<string> {
  const generic = rebuildProductLink({ shopId: product.shopId, itemId: product.itemId });
  if (!e.campaign.convertAffiliate || !deps.shopee.account) {
    return wrapForTracking(deps, e, canonicalProductId, groupId, generic);
  }
  try {
    // subId2 = a MESMA derivação que vai no link (subIdSeguro do grupoId). O
    // relatório Shopee devolve este subId2 no utmContent; a reconciliação faz
    // lerSubidMapa(contaId, subId2) p/ recuperar o grupo. Sem registrar o mapa,
    // TODA comissão de campanha própria cai em "não atribuído". Registramos
    // ANTES de gerar o link (append-only/idempotente; ON CONFLICT DO NOTHING).
    const subId2Group = safeSubId(groupId);
    const subId1Campaign = safeSubId(e.campaign.campaignId);
    await registerSubidMap(e.accountId, subId2Group, groupId, deps.db);
    // subId1 = subIdSeguro(campanha_id) é namespaced/lossy → grava o mapa inverso
    // subId1→campanha_id (append-only) p/ a reconciliação resolver a campanha do
    // relatório Shopee. Sem isto a comissão atribuiria pelo subId cru. (C9)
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
    // CHAVES DA CONTA falharam EM OPERAÇÃO (era ativa) → avisa o usuário e pausa a
    // campanha (nunca cai pra genérico em silêncio). Efeito colateral aditivo: a
    // notificação é best-effort e o throw original PROPAGA inalterado (rollback).
    if (err instanceof ShopeeError && err.kind === "chaves_invalidas") {
      await (deps.notif ?? NOTIF_NOOP).emit({
        type: "chaves_shopee_falharam",
        entityRef: e.accountId,
      });
    }
    throw err;
  }
}

/** Um post já montado p/ um grupo (sem reserva/pedido gravados). */
export interface PreparedPost {
  groupId: string;
  post: Job["post"];
  templateVersion: number;
  link: string;
  rateKey: string;
}

export type PrepareResult =
  | { outcome: "link_invalido" | "erro_transitorio" }
  | {
      outcome: "resolvido";
      canonicalProductId: string;
      cycle: bigint;
      posts: PreparedPost[];
    };

/**
 * PREPARA (sem gravar) os posts de um link p/ um subconjunto de grupos — reusa o
 * MESMO resolve + geração de link (afiliado/genérico + wrapper de tracking) +
 * montagem do `processarLink`, mas NÃO toca reserva/pedido/outbox. É o pré-passo
 * que CONTROLES §1 (Forçar) precisa: resolver o link→produto e montar o `post`
 * antes de delegar ao domínio `forcar` (que cuida da reserva forçada + auditoria).
 *
 * `gruposIds`, quando dado, restringe aos grupos pedidos QUE TAMBÉM são alvo
 * elegíveis da campanha (interseção com o snapshot); ausente = todos os alvos.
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
    const { post, templateVersion } = buildPost({
      jobId,
      product: toAssembly(product),
      link,
      template: e.campaign.template,
      variables: e.campaign.variables,
      coupon: e.campaign.coupon ?? null,
      preview: e.campaign.preview,
      mode: e.campaign.previewMode === "midia" ? "midia" : "card",
    });
    posts.push({ groupId, post, templateVersion, link, rateKey: groupId });
  }

  return { outcome: "resolvido", canonicalProductId, cycle, posts };
}

/**
 * §1 — processa 1 link: resolve, dedup por produto canônico (via reservas),
 * fan-out por grupo (reserva→monta→pedido+outbox). Idêntico p/ ingestão e
 * colagem.
 */
export async function processLink(
  deps: PipelineDeps,
  e: ProcessLinkInput,
): Promise<ProcessLinkResult> {
  const now = (deps.now ?? (() => new Date()))();
  const empty: ProcessLinkResult = {
    outcome: "resolvido",
    expectedGroups: 0,
    firedGroups: 0,
    groupsInCooldown: 0,
    alreadyProcessed: false,
  };

  // Etapa A — resolver.
  const res = await resolve(deps, e.accountId, e.rawLink);
  if (!res.ok) {
    // NOTIFICAÇÃO (efeito colateral aditivo): falha transitória da Shopee = o link
    // não resolveu agora → "resolução indisponível" (entidade=campanha; reenfileire
    // manual). Coalesce na janela do catálogo. `link_invalido` é desfecho normal de
    // borda (link ruim do usuário) e NÃO notifica.
    if (res.outcome === "erro_transitorio") {
      await (deps.notif ?? NOTIF_NOOP).emit({
        type: "resolucao_indisponivel",
        entityRef: e.campaign.campaignId,
      });
    }
    return { ...empty, outcome: res.outcome };
  }
  const { canonicalProductId, product } = res;

  // Etapa C — grupos-alvo (já filtrados no snapshot).
  const groups = e.campaign.groups;
  if (groups.length === 0) {
    // resolvido mas sem cobertura → reação ❌ "sem cobertura".
    // NOTIF: `grupo_descoberto` NÃO é fiado aqui. O gate do catálogo exige um
    // PEDIDO já `aguardando_cobertura` no grupo, que só nasce quando a campanha
    // tem grupo-alvo mas a fila não acha chip curado — transição que vive no
    // substrato @divulga/queue (aguardando_cobertura), não no pipeline (que aqui
    // nem chega a gravar pedido por não ter grupo). Fiar na borda da fila que
    // marca `aguardando_cobertura`, chamando emitir({tipo:'grupo_descoberto',
    // entidadeRef: grupoId}) — o próprio emitir() reconfere o gate. Deferido.
    return { ...empty, outcome: "resolvido", canonicalProductId, expectedGroups: 0 };
  }

  const cycle = cooldownCycle(now.getTime(), e.campaign.cooldownDurationMs);

  let firedGroups = 0;
  let groupsInCooldown = 0;

  // Etapa D — por grupo: reserva → monta → pedido+outbox (uma TX por grupo).
  for (const groupId of groups) {
    const jobId = campaignJobId({
      accountId: e.accountId,
      canonicalProductId,
      groupId,
      cycle,
    });

    // Link gerado FORA da TX (faz rede; idempotente por cache).
    const link = await groupLink(deps, e, canonicalProductId, product, groupId);

    const fired = await withAccount(
      e.accountId,
      async (tx) => {
        // (1) RESERVA ATÔMICA — INSERT ... ON CONFLICT DO UPDATE quando `liberada`.
        // Reserva `tentativa`/`definitiva` no ciclo → DO NOTHING (dedup natural: o
        // produto já está em voo ou já entregou neste ciclo). Reserva `liberada`
        // (terminal não-entregue do ciclo anterior) é VAGA LIVRE → re-arma p/ a
        // re-tentativa no mesmo ciclo (sem isto `liberada` seria beco sem saída).
        // O WHERE no DO UPDATE devolve 1 só quando de fato re-armou.
        const reserved = await tx.$executeRaw`
          INSERT INTO reserva_cooldown
            (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq,
             id_pedido, estado, criado_em, atualizado_em)
          VALUES (${e.accountId}, ${canonicalProductId}, ${groupId},
                  ${cycle}, '', ${jobId}, 'tentativa'::"ReservaCooldownEstado",
                  ${now}, ${now})
          ON CONFLICT (conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq)
          DO UPDATE SET
            estado = 'tentativa'::"ReservaCooldownEstado",
            id_pedido = EXCLUDED.id_pedido,
            atualizado_em = ${now}
          WHERE reserva_cooldown.estado = 'liberada'::"ReservaCooldownEstado"
        `;
        if (reserved === 0) {
          return false; // já reservado (tentativa/definitiva) neste ciclo → PULA.
        }

        // (2) MONTA — função pura (zero I/O). Lança → rollback (reserva incluída).
        const { post, templateVersion } = buildPost({
          jobId,
          product: toAssembly(product),
          link,
          template: e.campaign.template,
          variables: e.campaign.variables,
          coupon: e.campaign.coupon ?? null,
          preview: e.campaign.preview,
          mode: e.campaign.previewMode === "midia" ? "midia" : "card",
        });

        // (3) PEDIDO + OUTBOX na MESMA TX.
        const envelope: Job = {
          job_id: jobId,
          account_id: e.accountId as Job["conta_id"],
          group_id: groupId as Job["grupo_id"],
          source: { type: "campanha", campaign_id: e.campaign.campaignId as never },
          batch_id: e.campaign.campaignId as Job["batch_id"],
          rate_key: groupId as string as Job["rate_key"], // campanha: rate_key = grupo
          post,
          template_version: templateVersion,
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
          data: [jobRow(envelope, now)],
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

  return {
    outcome: "resolvido",
    canonicalProductId,
    expectedGroups: groups.length,
    firedGroups,
    groupsInCooldown,
    alreadyProcessed: firedGroups === 0 && groupsInCooldown === groups.length,
    cycle,
  };
}

/**
 * Linha do pedido (createMany) a partir do envelope.
 *
 * GATING INICIAL: o `pedido` é gravado AQUI (FK da outbox exige que ele exista
 * antes), então o relay `depositar` o vê como `duplicado` e NÃO re-aplica gating.
 * Por isso o sub_estado inicial é semeado aqui, espelhando `gatingInicial` da
 * fila:
 *  - SEM politica_disparo (disparo rápido) → nasce `elegivel` (passagem-livre).
 *  - COM politica → nasce `aguardando_janela` com disponivel_em = agora; o
 *    `tickGating` da fila promove a `elegivel` respeitando janela/dias/intervalo
 *    por rate_key (a posse do gating fino fica na fila).
 */
export function jobRow(envelope: Job, now: Date): Prisma.PedidoCreateManyInput {
  const freePass = !envelope.blast_policy;
  return {
    jobId: envelope.job_id,
    accountId: envelope.account_id,
    groupId: envelope.group_id,
    source: envelope.source.type as Prisma.PedidoCreateManyInput["origem"],
    batchId: envelope.batch_id,
    rateKey: envelope.rate_key,
    post: envelope.post as Prisma.InputJsonValue,
    templateVersion: envelope.template_version ?? null,
    blastPolicy: envelope.blast_policy
      ? (envelope.blast_policy as Prisma.InputJsonValue)
      : Prisma.JsonNull,
    state: "pendente",
    subState: freePass ? "elegivel" : "aguardando_janela",
    availableAt: now,
    depositedAt: now,
  };
}
