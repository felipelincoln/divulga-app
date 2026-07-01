// REDIRECT — click handlers (PURE logic, no server, no Prisma).
//
// Two paths, both APPEND-ONLY (each tap = 1 event; never dedup/update — the event
// is a raw signal for metrics, which aggregate later):
//
//   /r/:slug                       → PRODUCT click    → 302 to the real link
//   /c/:invite_link/:source        → ACQUISITION click → 302 to the group invite
//
// Product-click order: resolve wrapper by SLUG (nonexistent → 404) → record event
// → 302. The slug is a short random token (unguessable): it IS the anti-forgery
// key — no wrapper for the slug means 404 (there's no more HMAC in the path). The
// event is recorded BEFORE the 302 and is independent of the redirect succeeding
// (engagement is the signal; the destination is just UX).

import {
  type ClickPort,
  type InvitePort,
  type Result,
  type WrapperPort,
} from "./types.js";

export interface ProductClickDeps {
  wrappers: WrapperPort;
  clicks: ClickPort;
  now?: () => Date;
}

export interface ProductClickParams {
  /** Short slug of the /r/:slug route (= wrapper id). Unguessable key. */
  slug: string;
  uaHash?: string | null;
  ipHash?: string | null;
}

/**
 * PRODUCT click handler. Resolves the wrapper by SLUG, records the clique_evento
 * (append-only) and returns the 302 to the real link. Click attribution uses the
 * (batch_id, grupo_id) pair from the resolved wrapper ITSELF.
 *
 * 404 (not_found) when: slug with no wrapper (unguessable slug = anti-forgery).
 */
export async function registerProductClick(
  deps: ProductClickDeps,
  params: ProductClickParams,
): Promise<Result> {
  const wrapper = await deps.wrappers.resolve(params.slug);
  // No wrapper for the slug → 404. The slug is unguessable: not existing = forgery/junk.
  if (!wrapper) return { type: "not_found" };

  const ts = (deps.now ?? (() => new Date()))();
  await deps.clicks.saveProduct({
    accountId: wrapper.accountId,
    batchId: wrapper.batchId,
    groupId: wrapper.groupId,
    canonicalProductId: wrapper.canonicalProductId,
    ts,
    uaHash: params.uaHash ?? null,
    ipHash: params.ipHash ?? null,
  });

  return { type: "redirect", location: wrapper.destination };
}

export interface InviteClickDeps {
  invites: InvitePort;
  /** Wait-page URL when there's no eligible group (account default). */
  waitPage: string;
  now?: () => Date;
}

export interface InviteClickParams {
  inviteLinkId: string;
  /** opaque source label captured from the URL; passed to metrics uninterpreted. */
  source?: string | null;
}

/**
 * INVITE/acquisition click handler. Resolves the link, picks the invite of the
 * best eligible group (grupo_invite_cache), records the convite_clique_evento
 * (append-only) and 302s to the WhatsApp invite.
 *
 * No eligible group → records the event with `sem_grupo_elegivel=true` and sends
 * the clicker to the wait page (nothing is silently lost — roteador-de-convite §3).
 * Nonexistent link → 404.
 */
export async function registerInviteClick(
  deps: InviteClickDeps,
  params: InviteClickParams,
): Promise<Result> {
  const link = await deps.invites.resolveLink(params.inviteLinkId);
  if (!link) return { type: "not_found" };

  const ts = (deps.now ?? (() => new Date()))();
  const invite = await deps.invites.chooseInvite(params.inviteLinkId);

  // the path's source overrides the link's default label, when present.
  const sourceLabel = params.source ?? link.sourceLabel ?? null;

  if (!invite) {
    await deps.invites.saveCapture({
      accountId: link.accountId,
      inviteLinkId: link.inviteLinkId,
      sourceLabel,
      ts,
      routedToGroupId: null,
      noEligibleGroup: true,
    });
    return { type: "espera", location: deps.waitPage };
  }

  await deps.invites.saveCapture({
    accountId: link.accountId,
    inviteLinkId: link.inviteLinkId,
    sourceLabel,
    ts,
    routedToGroupId: invite.groupId,
    noEligibleGroup: false,
  });

  return { type: "redirect", location: inviteUrl(invite.inviteCode) };
}

/** Builds the public WhatsApp invite URL from the invite code. */
export function inviteUrl(inviteCode: string): string {
  return `https://chat.whatsapp.com/${inviteCode}`;
}
