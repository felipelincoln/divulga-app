// INVITE ROUTER — the module's own barrel.
//
// (Do NOT edit packages/domain/src/index.ts: several tracks run in parallel; the
// package barrel is wired up later. This index is the router's entry point.)
//
// Contents:
//  - InviteLinkStore: CRUD for unlimited links, each with its own subset of
//    groups (enable/disable/archive; never hard-delete).
//  - Router: click routing with optimistic reservation + invite cache.
//  - InviteTransportReader: port to read the invite code/members via the admin chip
//    (fake in tests).

export { InviteLinkStore } from "./crud.js";
export type { InviteLinkStoreDeps } from "./crud.js";

export { Router } from "./router.js";
export type { RouterDeps } from "./router.js";

export {
  DEFAULT_MEMBER_LIMIT,
  inviteUrl,
} from "./types.js";
export type {
  InviteCriterion,
  InviteLinkId,
  InviteLinkView,
  CreateInviteLinkInput,
  RoutingOutcome,
  InviteTransportReader,
} from "./types.js";
