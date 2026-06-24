// REDIRECT — handlers de clique (lógica PURA, sem servidor nem Prisma).
//
// Dois caminhos, ambos APPEND-ONLY (cada tap = 1 evento; nunca dedup/update —
// o evento é um sinal cru pras métricas, que agregam depois):
//
//   /r/:batch_id/:grupo_id/:token  → clique de PRODUTO  → 302 pro link real
//   /c/:convite_link/:origem       → clique de CAPTAÇÃO → 302 pro convite do grupo
//
// Ordem do clique de produto: valida token (forja → 404) → resolve wrapper
// (inexistente → 404) → grava evento → 302. O evento é gravado ANTES do 302 e
// independe do redirect dar certo (engajamento é o sinal; o destino é só UX).

import {
  type CliquePort,
  type ConvitePort,
  type Resultado,
  type WrapperPort,
} from "./tipos.js";
import { verificarToken } from "./token.js";

export interface CliqueProdutoDeps {
  wrappers: WrapperPort;
  cliques: CliquePort;
  /** Segredo HMAC do token anti-forja (env na borda). */
  segredoToken: string;
  now?: () => Date;
}

export interface CliqueProdutoParams {
  batchId: string;
  grupoId: string;
  token: string;
  uaHash?: string | null;
  ipHash?: string | null;
}

/**
 * Handler do clique de PRODUTO. Valida o token (anti-forja), resolve o wrapper,
 * grava o clique_evento (append-only) e devolve o 302 pro link real.
 *
 * 404 (nao_encontrado) quando: token inválido/forjado OU par sem wrapper.
 */
export async function registrarCliqueProduto(
  deps: CliqueProdutoDeps,
  params: CliqueProdutoParams,
): Promise<Resultado> {
  const wrapper = await deps.wrappers.resolver(params.batchId, params.grupoId);
  // Sem wrapper → não há conta_id confiável p/ validar o token; trata como 404.
  // (A validação do token usa o conta_id do wrapper resolvido — o par no caminho
  //  só é "verdadeiro" se existir um wrapper que o emitiu.)
  if (!wrapper) return { tipo: "nao_encontrado" };

  const tokenOk = verificarToken(deps.segredoToken, {
    contaId: wrapper.contaId,
    batchId: params.batchId,
    grupoId: params.grupoId,
    token: params.token,
  });
  if (!tokenOk) return { tipo: "nao_encontrado" };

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
