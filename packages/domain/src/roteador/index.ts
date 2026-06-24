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

export { ConviteLinkStore } from "./crud.js";
export type { ConviteLinkStoreDeps } from "./crud.js";

export { Roteador } from "./roteador.js";
export type { RoteadorDeps } from "./roteador.js";

export {
  LIMITE_MEMBROS_PADRAO,
  urlConvite,
} from "./tipos.js";
export type {
  ConviteCriterio,
  ConviteLinkId,
  ConviteLinkView,
  CriarConviteLinkInput,
  DesfechoRoteamento,
  LeitorConviteTransporte,
} from "./tipos.js";
