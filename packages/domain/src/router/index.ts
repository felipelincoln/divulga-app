// INVITE ROUTER — the module's own barrel (re-exported from the package barrel at
// packages/domain/src/index.ts).
//
// Contents:
//  - InviteLinkStore: single WRITE owner of invite_link + invite_link_group. CRUD for
//    unlimited links, each with its own subset of groups (enable/disable/archive;
//    never hard-delete). Seeds estimated_space on insert so new links route at once.
//  - Router: single owner of group_invite_cache + invite_click_event. Click routing
//    with optimistic reservation + invite cache.
//  - InviteTransportReader: port to read the invite code/members via the admin chip
//    (fake in tests).

export { InviteLinkStore } from "./crud.js";
export type { InviteLinkStoreDeps } from "./crud.js";

export { Router } from "./router.js";
export type { RouterDeps } from "./router.js";

export { renderInviteLanding } from "./landing.js";
export type { InviteLandingView } from "./landing.js";

export {
  DEFAULT_MEMBER_LIMIT,
  InviteLinkError,
  inviteUrl,
} from "./types.js";
export type {
  InviteCriterion,
  InviteLinkId,
  InviteLinkView,
  InviteLinkDetail,
  InviteLinkListItem,
  ListInviteLinksOpts,
  ListInviteLinksResult,
  CreateInviteLinkInput,
  UpdateInviteLinkPatch,
  RoutingOutcome,
  InviteTransportReader,
} from "./types.js";
