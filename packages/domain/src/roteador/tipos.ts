// ROTEADOR DE CONVITE — tipos públicos. Fonte: ~/Repos/divulga/roteador-de-convite.md
//
// Links de convite ILIMITADOS; cada link tem o PRÓPRIO conjunto de grupos (N:N via
// convite_link_grupo). No clique, o roteador escolhe o MELHOR grupo entre os do link
// (critério: menos cheio, respeitando o limite de membros) com RESERVA OTIMISTA
// (espaco_estimado decrementado por clique servido) — cliques concorrentes não
// convergem todos no grupo mais vazio nem estouram o limite. Grupo cheio → próximo;
// todos cheios/inelegíveis → desfecho "sem grupo elegível" (página de espera).

import type { GroupId } from "@divulga/queue";

/** Critério de "melhor grupo". Hoje só `menos_cheio` (espelha ConviteCriterio). */
export type InviteCriterion = "menos_cheio";

/** Limite de membros por grupo do WhatsApp (default; pode ser sobrescrito). */
export const DEFAULT_MEMBER_LIMIT = 1024;

/** Branded id de link de convite (slug no subdomínio da conta). */
export type InviteLinkId = string & { readonly __brand: "ConviteLinkId" };

/** Entrada do CRUD: cria/atualiza um link com seu subconjunto de grupos. */
export interface CreateInviteLinkInput {
  /** slug estável no subdomínio (id da linha). Gerado pelo chamador. */
  id: string;
  name: string;
  /** Grupos atendidos por ESTE link (subconjunto). Pode ser vazio na criação. */
  groupIds: string[];
  criterion?: InviteCriterion;
  /** Rótulo opaco de origem (default do link; o clique pode sobrescrever). */
  sourceLabel?: string | null;
}

/** Visão de um link com seus grupos (saída do CRUD). */
export interface InviteLinkView {
  id: string;
  name: string;
  criterion: InviteCriterion;
  sourceLabel: string | null;
  state: "ativo" | "desabilitado" | "arquivado";
  groupIds: string[];
}

/**
 * Desfecho de um clique roteado.
 *  - roteado:        achou grupo elegível; `inviteCode`+`grupoId` preenchidos.
 *  - sem_grupo:      todos os grupos do link cheios/inelegíveis → página de espera.
 *  - link_invalido:  link inexistente/arquivado/desabilitado.
 */
export type RoutingOutcome =
  | {
      type: "roteado";
      groupId: GroupId;
      inviteCode: string;
      /** URL de convite do WhatsApp p/ o redirect 302. */
      url: string;
    }
  | { type: "sem_grupo" }
  | { type: "link_invalido" };

/**
 * Port p/ o transporte: lê, via chip admin do grupo, o invite code (estável) e a
 * contagem de membros. Nos testes é um fake. O roteador cacheia o invite code
 * (grupo_invite_cache) p/ não depender do chip admin online no instante do clique.
 */
export interface InviteTransportReader {
  /**
   * Lê o invite code do grupo via um chip admin. Lança/rejeita se não houver
   * chip admin operável ou se a leitura falhar → o roteador trata como inelegível.
   */
  readInviteCode(groupId: string): Promise<string>;
  /** Contagem de membros atual do grupo (groupMetadata). */
  readMemberCount(groupId: string): Promise<number>;
}

/** Monta a URL de convite a partir do code (default: chat.whatsapp.com). */
export function inviteUrl(inviteCode: string): string {
  return `https://chat.whatsapp.com/${inviteCode}`;
}
