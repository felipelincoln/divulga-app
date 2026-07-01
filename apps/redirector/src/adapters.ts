// REDIRECTOR — Prisma adapters for the domain ports (under RLS withAccount).
//
// Each adapter opens its own transaction per call (stateless). RLS requires
// `app.account_id` to be set, but the redirector is PUBLIC: the clicker carries
// no account. The account comes from the records themselves — we resolve the
// wrapper/link first in a context that can see ALL accounts (there's no read
// multi-tenancy here: the slug/pair is global). Decision: for the resolution read
// we use raw prisma (no withAccount) — these are append-only tracking tables, no
// business secret, and the key is already globally unique. WRITING the event runs
// inside withAccount(resolved_account) to honor the INSERT policy.

import { prisma, withAccount, type PrismaClient } from "@divulga/db";
import type { ClickPort, WrapperPort } from "@divulga/domain/redirect";
import { Router, type InviteTransportReader } from "@divulga/domain";

export function wrapperAdapter(db: PrismaClient = prisma): WrapperPort {
  return {
    async resolve(slug) {
      // PUBLIC resolution by slug (= id, PK). Raw Prisma (no withAccount): the
      // clicker carries no account and the slug is global/unguessable — following
      // the same pattern as resolveAccountFromLink. The account comes from the wrapper.
      const w = await db.redirectWrapper.findUnique({
        where: { id: slug },
        select: {
          accountId: true,
          batchId: true,
          groupId: true,
          canonicalProductId: true,
          destination: true,
        },
      });
      return w ?? null;
    },
  };
}

export function cliqueAdapter(db: PrismaClient = prisma): ClickPort {
  return {
    async saveProduct(ev) {
      // APPEND-ONLY: pure create (never upsert) → 2 clicks = 2 rows.
      await withAccount(
        ev.accountId,
        (tx) =>
          tx.clickEvent.create({
            data: {
              accountId: ev.accountId,
              batchId: ev.batchId,
              groupId: ev.groupId,
              canonicalProductId: ev.canonicalProductId,
              ts: ev.ts,
              type: "product",
            },
          }),
        db,
      );
      // ua/ip hash: the current clique_evento schema carries no ua/ip columns
      // (01-data-model keeps the event minimal: batch_id, grupo_id, ts, tipo).
      // The hashes reach this far (the port) for when the column exists; for now
      // they aren't persisted — flagged so it doesn't look like data is lost.
    },
  };
}

// NOTE: the old `conviteAdapter` (read-only ConvitePort: chooseInvite via ordered
// findMany, no reservation) was REPLACED by the real Router below — optimistic
// reservation + decrement + re-route + click recording (RoutingOutcome). The
// domain handler `registrarCliqueConvite`/`ConvitePort` still lives in
// @divulga/domain/redirect for anyone wanting the pure edge; the redirector calls
// the Router directly on the /c route (server.ts).

// ─── REAL ROUTER (C14b) ──────────────────────────────────────────────────────
//
// The redirector is PUBLIC and stateless — it has NO registry of live chips, so
// it can never open a Baileys socket to read an invite code. So the Router runs
// here CACHE-ONLY: it reads only `grupo_invite_cache` (populated by the C14a
// scheduler in the worker); the live reader ALWAYS rejects → when the cache is
// missing/expired, the group becomes ineligible and the router re-routes to the
// next (correct behavior: capacity only counts with a fresh code). The optimistic
// reservation (atomic decrement) and the click recording stay in the Router
// itself. (DESIGN C14b)

/** Reader that does NOT talk to WhatsApp (public redirector). Forces ineligible on a miss. */
const cacheOnlyReader: InviteTransportReader = {
  async readInviteCode() {
    throw new Error("redirector is cache-only (no admin chip in the public process)");
  },
  async readMemberCount() {
    throw new Error("redirector is cache-only (no admin chip in the public process)");
  },
};

/**
 * Cache-only router for the redirector. `inviteTtlMs` aligned with the C14a
 * scheduler (24h): the click normally hits the cache and never calls the live
 * reader.
 */
export function criarRoteador(db: PrismaClient = prisma): Router {
  return new Router({
    db,
    transport: cacheOnlyReader,
    inviteTtlMs: 24 * 60 * 60 * 1000,
  });
}

/**
 * Resolves the account + state of an invite_link with RAW PRISMA (no withAccount):
 * the clicker carries no account, and the slug is global. `Router.route` opens the
 * `withAccount(accountId)` internally for the reservation + click INSERT under RLS.
 *
 * RLS: invite_link_group and group_invite_cache now carry account_id and have the
 * account_isolation policy (migration 20260630000000_invite_tables_account_id_rls).
 * The reservation's `SELECT ... FOR UPDATE OF clg SKIP LOCKED` runs under
 * app.account_id=accountId: both clg and the joined group are filtered to the
 * account, and the row-lock applies to the visible rows (RLS does not block locking).
 */
export async function resolveAccountFromLink(
  inviteLinkId: string,
  db: PrismaClient = prisma,
): Promise<{
  accountId: string;
  sourceLabel: string | null;
  landingMode: boolean;
} | null> {
  const link = await db.inviteLink.findUnique({
    where: { id: inviteLinkId },
    select: { accountId: true, state: true, sourceLabel: true, landingMode: true },
  });
  if (!link || link.state !== "active") return null;
  return {
    accountId: link.accountId,
    sourceLabel: link.sourceLabel,
    landingMode: link.landingMode,
  };
}
