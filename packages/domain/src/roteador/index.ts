// ROTEADOR DE CONVITE — barrel próprio do módulo.
//
// (NÃO editar packages/domain/src/index.ts: vários tracks rodam em paralelo; o
// barrel do pacote é fiado depois. Este index é o ponto de entrada do roteador.)
//
// Conteúdo:
//  - ConviteLinkStore: CRUD de links ilimitados, cada um com seu subconjunto de
//    grupos (habilitar/desabilitar/arquivar; nunca hard-delete).
//  - Roteador: roteamento de clique com reserva otimista + cache de invite.
//  - LeitorConviteTransporte: port p/ ler invite code/membros via chip admin
//    (fake nos testes).

export { InviteLinkStore } from "./crud.js";
export type { InviteLinkStoreDeps } from "./crud.js";

export { Router } from "./roteador.js";
export type { RouterDeps } from "./roteador.js";

export {
  DEFAULT_MEMBER_LIMIT,
  inviteUrl,
} from "./tipos.js";
export type {
  InviteCriterion,
  InviteLinkId,
  InviteLinkView,
  CreateInviteLinkInput,
  RoutingOutcome,
  InviteTransportReader,
} from "./tipos.js";
