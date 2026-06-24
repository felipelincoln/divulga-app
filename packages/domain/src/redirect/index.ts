// @divulga/domain — REDIRECT (lógica de clique do redirector).
//
// Barrel PRÓPRIO deste subdiretório (o index.ts raiz do domain é fiado depois,
// fora deste track). A borda apps/redirector importa daqui via subpath.

export {
  registrarCliqueProduto,
  registrarCliqueConvite,
  conviteUrl,
  type CliqueProdutoDeps,
  type CliqueProdutoParams,
  type CliqueConviteDeps,
  type CliqueConviteParams,
} from "./clique.js";

export {
  obterOuCriarWrapper,
  type WrapperRepoDeps,
  type WrapperStore,
  type WrapperRow,
  type WrapperPublico,
  type GerarSlug,
} from "./wrapper-repo.js";

export { tokenWrapper, verificarToken } from "./token.js";

export {
  type WrapperPort,
  type CliquePort,
  type ConvitePort,
  type WrapperResolvido,
  type ConviteResolvido,
  type ConviteLinkResolvido,
  type CliqueProdutoEvento,
  type CliqueConviteEvento,
  type CliqueAssinatura,
  type Resultado,
} from "./tipos.js";
