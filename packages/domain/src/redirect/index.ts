// @divulga/domain — REDIRECT (the redirector's click logic).
//
// OWN barrel for this subdirectory (the domain's root index.ts is wired up later,
// outside this track). The apps/redirector edge imports from here via subpath.

export {
  registerProductClick,
  registerInviteClick,
  inviteUrl,
  type ProductClickDeps,
  type ProductClickParams,
  type InviteClickDeps,
  type InviteClickParams,
} from "./click.js";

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
} from "./types.js";
