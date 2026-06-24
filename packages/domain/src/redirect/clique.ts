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
  type CliquePort,
  type ConvitePort,
  type Resultado,
  type WrapperPort,
} from "./tipos.js";

export interface CliqueProdutoDeps {
  wrappers: WrapperPort;
  cliques: CliquePort;
  now?: () => Date;
}

export interface CliqueProdutoParams {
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
export async function registrarCliqueProduto(
  deps: CliqueProdutoDeps,
  params: CliqueProdutoParams,
): Promise<Resultado> {
  const wrapper = await deps.wrappers.resolver(params.slug);
  // Sem wrapper p/ o slug → 404. O slug é inadivinhável: não existir = forja/lixo.
  if (!wrapper) return { tipo: "nao_encontrado" };

  const ts = (deps.now ?? (() => new Date()))();
  await deps.cliques.gravarProduto({
    contaId: wrapper.contaId,
    batchId: wrapper.batchId,
    grupoId: wrapper.grupoId,
    ts,
    uaHash: params.uaHash ?? null,
    ipHash: params.ipHash ?? null,
  });

  return { tipo: "redirect", location: wrapper.destino };
}

export interface CliqueConviteDeps {
  convites: ConvitePort;
  /** URL da página de espera quando não há grupo elegível (default da conta). */
  paginaEspera: string;
  now?: () => Date;
}

export interface CliqueConviteParams {
  conviteLinkId: string;
  /** rótulo opaco de origem capturado da URL; repassado às métricas sem interpretar. */
  origem?: string | null;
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
export async function registrarCliqueConvite(
  deps: CliqueConviteDeps,
  params: CliqueConviteParams,
): Promise<Resultado> {
  const link = await deps.convites.resolverLink(params.conviteLinkId);
  if (!link) return { tipo: "nao_encontrado" };

  const ts = (deps.now ?? (() => new Date()))();
  const convite = await deps.convites.escolherConvite(params.conviteLinkId);

  // origem do caminho sobrescreve a label default do link, quando presente.
  const origemLabel = params.origem ?? link.origemLabel ?? null;

  if (!convite) {
    await deps.convites.gravarCaptacao({
      contaId: link.contaId,
      conviteLinkId: link.conviteLinkId,
      origemLabel,
      ts,
      roteadoParaGrupoId: null,
      semGrupoElegivel: true,
    });
    return { tipo: "espera", location: deps.paginaEspera };
  }

  await deps.convites.gravarCaptacao({
    contaId: link.contaId,
    conviteLinkId: link.conviteLinkId,
    origemLabel,
    ts,
    roteadoParaGrupoId: convite.grupoId,
    semGrupoElegivel: false,
  });

  return { tipo: "redirect", location: conviteUrl(convite.inviteCode) };
}

/** Monta a URL pública do convite do WhatsApp a partir do invite code. */
export function conviteUrl(inviteCode: string): string {
  return `https://chat.whatsapp.com/${inviteCode}`;
}
