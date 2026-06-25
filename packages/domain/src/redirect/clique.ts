// REDIRECT — handlers de clique (lógica PURA, sem servidor nem Prisma).
//
// Dois caminhos, ambos APPEND-ONLY (cada tap = 1 evento; nunca dedup/update —
// o evento é um sinal cru pras métricas, que agregam depois):
//
//   /r/:slug                       → clique de PRODUTO  → 302 pro link real
//   /c/:convite_link/:origem       → clique de CAPTAÇÃO → 302 pro convite do grupo
//
// Ordem do clique de produto: resolve wrapper pelo SLUG (inexistente → 404) →
// grava evento → 302. O slug é um token curto aleatório (inadivinhável): ele
// É a chave anti-forja — sem wrapper p/ o slug, é 404 (não há mais HMAC no
// caminho). O evento é gravado ANTES do 302 e independe do redirect dar certo
// (engajamento é o sinal; o destino é só UX).

import {
  type ClickPort,
  type InvitePort,
  type Result,
  type WrapperPort,
} from "./tipos.js";

export interface ProductClickDeps {
  wrappers: WrapperPort;
  clicks: ClickPort;
  now?: () => Date;
}

export interface ProductClickParams {
  /** Slug curto da rota /r/:slug (= id do wrapper). Chave inadivinhável. */
  slug: string;
  uaHash?: string | null;
  ipHash?: string | null;
}

/**
 * Handler do clique de PRODUTO. Resolve o wrapper pelo SLUG, grava o
 * clique_evento (append-only) e devolve o 302 pro link real. A atribuição do
 * clique usa o par (batch_id, grupo_id) do PRÓPRIO wrapper resolvido.
 *
 * 404 (nao_encontrado) quando: slug sem wrapper (slug inadivinhável = anti-forja).
 */
export async function registerProductClick(
  deps: ProductClickDeps,
  params: ProductClickParams,
): Promise<Result> {
  const wrapper = await deps.wrappers.resolve(params.slug);
  // Sem wrapper p/ o slug → 404. O slug é inadivinhável: não existir = forja/lixo.
  if (!wrapper) return { type: "nao_encontrado" };

  const ts = (deps.now ?? (() => new Date()))();
  await deps.clicks.saveProduct({
    accountId: wrapper.accountId,
    batchId: wrapper.batchId,
    groupId: wrapper.groupId,
    ts,
    uaHash: params.uaHash ?? null,
    ipHash: params.ipHash ?? null,
  });

  return { type: "redirect", location: wrapper.destination };
}

export interface InviteClickDeps {
  invites: InvitePort;
  /** URL da página de espera quando não há grupo elegível (default da conta). */
  waitPage: string;
  now?: () => Date;
}

export interface InviteClickParams {
  inviteLinkId: string;
  /** rótulo opaco de origem capturado da URL; repassado às métricas sem interpretar. */
  source?: string | null;
}

/**
 * Handler do clique de CONVITE/captação. Resolve o link, escolhe o convite do
 * melhor grupo elegível (grupo_invite_cache), grava o convite_clique_evento
 * (append-only) e 302 pro convite do WhatsApp.
 *
 * Sem grupo elegível → grava o evento com `sem_grupo_elegivel=true` e manda o
 * clicante pra página de espera (nada se perde calado — roteador-de-convite §3).
 * Link inexistente → 404.
 */
export async function registerInviteClick(
  deps: InviteClickDeps,
  params: InviteClickParams,
): Promise<Result> {
  const link = await deps.invites.resolveLink(params.inviteLinkId);
  if (!link) return { type: "nao_encontrado" };

  const ts = (deps.now ?? (() => new Date()))();
  const convite = await deps.invites.chooseInvite(params.inviteLinkId);

  // origem do caminho sobrescreve a label default do link, quando presente.
  const sourceLabel = params.source ?? link.sourceLabel ?? null;

  if (!convite) {
    await deps.invites.saveCapture({
      accountId: link.accountId,
      inviteLinkId: link.inviteLinkId,
      sourceLabel,
      ts,
      routedToGroupId: null,
      noEligibleGroup: true,
    });
    return { type: "espera", location: deps.waitPage };
  }

  await deps.invites.saveCapture({
    accountId: link.accountId,
    inviteLinkId: link.inviteLinkId,
    sourceLabel,
    ts,
    routedToGroupId: convite.groupId,
    noEligibleGroup: false,
  });

  return { type: "redirect", location: inviteUrl(convite.inviteCode) };
}

/** Monta a URL pública do convite do WhatsApp a partir do invite code. */
export function inviteUrl(inviteCode: string): string {
  return `https://chat.whatsapp.com/${inviteCode}`;
}
