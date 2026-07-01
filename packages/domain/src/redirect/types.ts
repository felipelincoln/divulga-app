// REDIRECT — the ports the click logic depends on.
//
// The click logic is PURE and testable: it imports neither Prisma nor Fastify. It
// receives these ports by injection; the edge (apps/redirector) implements the
// real adapters against @divulga/db. The tests inject in-memory fakes → exercise
// all the logic (token, append-only, 302, 404) without standing up Postgres or a server.

/** Pseudonymous hash of the clicker (ua/ip) — computed at the edge, opaque here. */
export interface ClickSignature {
  uaHash?: string | null;
  ipHash?: string | null;
}

/** Resolved product wrapper (redirect_wrapper) — canonical pair + destination. */
export interface ResolvedWrapper {
  accountId: string;
  batchId: string;
  groupId: string;
  /** The product this wrapper points to (per campaign×group×product). '' when none. */
  canonicalProductId: string;
  /** Real product link (rebuilt from the canonical pair, NEVER the pasted originUrl). */
  destination: string;
}

/** PRODUCT click event to record (APPEND-ONLY) in clique_evento. */
export interface ProductClickEvent {
  accountId: string;
  batchId: string;
  groupId: string;
  /** The clicked product (for per-product attribution in the campaign activity feed). */
  canonicalProductId: string;
  ts: Date;
  uaHash?: string | null;
  ipHash?: string | null;
}

/** INVITE/capture click event (APPEND-ONLY) in convite_clique_evento. */
export interface InviteClickEvent {
  accountId: string;
  inviteLinkId: string;
  sourceLabel?: string | null;
  ts: Date;
  routedToGroupId: string | null;
  noEligibleGroup: boolean;
}

/** Resolved group invite (grupo_invite_cache) for the final 302. */
export interface ResolvedInvite {
  groupId: string;
  inviteCode: string;
}

/** Resolved invite link (convite_link + secret for eligibility). */
export interface ResolvedInviteLink {
  accountId: string;
  inviteLinkId: string;
  sourceLabel?: string | null;
}

// ─── Ports (implemented at the edge against the DB; fakes in the tests) ───

export interface WrapperPort {
  /** Resolves the wrapper by slug (= id, the /r/:slug route segment). null → 404. */
  resolve(slug: string): Promise<ResolvedWrapper | null>;
}

export interface ClickPort {
  /** APPEND-ONLY: inserts a product clique_evento. Never updates/dedups. */
  saveProduct(ev: ProductClickEvent): Promise<void>;
}

export interface InvitePort {
  /** Resolves the invite link by slug. null → 404. */
  resolveLink(inviteLinkId: string): Promise<ResolvedInviteLink | null>;
  /**
   * Chooses the invite of the BEST eligible group for the link (from
   * grupo_invite_cache). null → no eligible group (wait page). The "best group"
   * choice + optimistic reservation belongs to the invite-router (outside this module).
   */
  chooseInvite(inviteLinkId: string): Promise<ResolvedInvite | null>;
  /** APPEND-ONLY: inserts a convite_clique_evento. */
  saveCapture(ev: InviteClickEvent): Promise<void>;
}

/** HTTP result the edge translates into a response (without coupling to Fastify). */
export type Result =
  | { type: "redirect"; location: string }
  | { type: "espera"; location: string } // no eligible group (302 to the wait page)
  | { type: "not_found" }; // 404
