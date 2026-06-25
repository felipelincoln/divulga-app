// @divulga/domain — REDIRECT (lógica de clique do redirector).
//
// Barrel PRÓPRIO deste subdiretório (o index.ts raiz do domain é fiado depois,
// fora deste track). A borda apps/redirector importa daqui via subpath.

export {
  registerProductClick,
  registerInviteClick,
  inviteUrl,
  type ProductClickDeps,
  type ProductClickParams,
  type InviteClickDeps,
  type InviteClickParams,
} from "./clique.js";

export {
  getOrCreateWrapper,
  generateShortSlug,
  type WrapperRepoDeps,
  type WrapperStore,
  type WrapperRow,
  type PublicWrapper,
  type GenerateSlug,
} from "./wrapper-repo.js";

export {
  type WrapperPort,
  type ClickPort,
  type InvitePort,
  type ResolvedWrapper,
  type ResolvedInvite,
  type ResolvedInviteLink,
  type ProductClickEvent,
  type InviteClickEvent,
  type ClickSignature,
  type Result,
} from "./tipos.js";
