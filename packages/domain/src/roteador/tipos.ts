// ROTEADOR DE CONVITE — tipos públicos. Fonte: ~/Repos/divulga/roteador-de-convite.md
//
// Links de convite ILIMITADOS; cada link tem o PRÓPRIO conjunto de grupos (N:N via
// convite_link_grupo). No clique, o roteador escolhe o MELHOR grupo entre os do link
// (critério: menos cheio, respeitando o limite de membros) com RESERVA OTIMISTA
// (espaco_estimado decrementado por clique servido) — cliques concorrentes não
// convergem todos no grupo mais vazio nem estouram o limite. Grupo cheio → próximo;
// todos cheios/inelegíveis → desfecho "sem grupo elegível" (página de espera).

import type { GrupoId } from "@divulga/queue";

/** Critério de "melhor grupo". Hoje só `menos_cheio` (espelha ConviteCriterio). */
export type ConviteCriterio = "menos_cheio";

/** Limite de membros por grupo do WhatsApp (default; pode ser sobrescrito). */
export const LIMITE_MEMBROS_PADRAO = 1024;

/** Branded id de link de convite (slug no subdomínio da conta). */
export type ConviteLinkId = string & { readonly __brand: "ConviteLinkId" };

/** Entrada do CRUD: cria/atualiza um link com seu subconjunto de grupos. */
export interface CriarConviteLinkInput {
  /** slug estável no subdomínio (id da linha). Gerado pelo chamador. */
  id: string;
  nome: string;
  /** Grupos atendidos por ESTE link (subconjunto). Pode ser vazio na criação. */
  grupoIds: string[];
  criterio?: ConviteCriterio;
  /** Rótulo opaco de origem (default do link; o clique pode sobrescrever). */
  origemLabel?: string | null;
}

/** Visão de um link com seus grupos (saída do CRUD). */
export interface ConviteLinkView {
  id: string;
  nome: string;
  criterio: ConviteCriterio;
  origemLabel: string | null;
  estado: "ativo" | "desabilitado" | "arquivado";
  grupoIds: string[];
}

/**
 * Desfecho de um clique roteado.
 *  - roteado:        achou grupo elegível; `inviteCode`+`grupoId` preenchidos.
 *  - sem_grupo:      todos os grupos do link cheios/inelegíveis → página de espera.
 *  - link_invalido:  link inexistente/arquivado/desabilitado.
 */
export type DesfechoRoteamento =
  | {
      tipo: "roteado";
      grupoId: GrupoId;
      inviteCode: string;
      /** URL de convite do WhatsApp p/ o redirect 302. */
      url: string;
    }
  | { tipo: "sem_grupo" }
  | { tipo: "link_invalido" };

/**
 * Port p/ o transporte: lê, via chip admin do grupo, o invite code (estável) e a
 * contagem de membros. Nos testes é um fake. O roteador cacheia o invite code
 * (grupo_invite_cache) p/ não depender do chip admin online no instante do clique.
 */
export interface LeitorConviteTransporte {
  /**
   * Lê o invite code do grupo via um chip admin. Lança/rejeita se não houver
   * chip admin operável ou se a leitura falhar → o roteador trata como inelegível.
   */
  lerInviteCode(grupoId: string): Promise<string>;
  /** Contagem de membros atual do grupo (groupMetadata). */
  lerContagemMembros(grupoId: string): Promise<number>;
}

/** Monta a URL de convite a partir do code (default: chat.whatsapp.com). */
export function urlConvite(inviteCode: string): string {
  return `https://chat.whatsapp.com/${inviteCode}`;
}
