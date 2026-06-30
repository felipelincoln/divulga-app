// ROUTER — on a hit to an invite_link, picks the BEST group among those served
// (least_full criterion) with OPTIMISTIC RESERVATION and re-routes if the chosen
// group fails.
//
// OPTIMISTIC RESERVATION (the crux): invite_link_group.estimated_space is the
// estimated number of slots that group has FOR THIS LINK. Picking the best group
// is a single guarded atomic UPDATE:
//
//     UPDATE invite_link_group SET estimated_space = estimated_space - 1
//      WHERE (link, group) = (best candidate with estimated_space > 0)
//      RETURNING group
//
// Since the decrement and the choice are ONE statement with a `> 0` guard, two
// concurrent hits do NOT converge on the same emptiest group nor blow past the
// limit: the 2nd hit sees the space already decremented (Postgres row lock
// serializes the UPDATE) and falls through to the next group with space. When the
// member snapshot is stale, the real send may fail with "group full" → we re-route
// after zeroing that group.
//
// estimated_space is (re)seeded from the cached member count (TTL): limit - members.
// Each served hit decrements it; the periodic reseed reconciles against the
// groupMetadata truth.

import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import { seedSpace } from "@divulga/contracts";
import type { GroupId } from "@divulga/queue";

import {
  DEFAULT_MEMBER_LIMIT,
  inviteUrl,
  type RoutingOutcome,
  type InviteTransportReader,
} from "./types.js";

export interface RouterDeps {
  db: PrismaClient;
  /** Port to read invite code + member count via admin chip (fake in tests). */
  transport: InviteTransportReader;
  /** Member limit per group. Default 1024. */
  memberLimit?: number;
  /** Invite code cache TTL (ms). Default 24h. */
  inviteTtlMs?: number;
  /** Member snapshot TTL for space reseed (ms). Default 5min. */
  membersTtlMs?: number;
  /** Clock (testable). */
  now?: () => Date;
}

export class Router {
  private readonly db: PrismaClient;
  private readonly transport: InviteTransportReader;
  private readonly memberLimit: number;
  private readonly inviteTtlMs: number;
  private readonly membersTtlMs: number;
  private readonly now: () => Date;

  constructor(deps: RouterDeps) {
    this.db = deps.db;
    this.transport = deps.transport;
    this.memberLimit = deps.memberLimit ?? DEFAULT_MEMBER_LIMIT;
    this.inviteTtlMs = deps.inviteTtlMs ?? 24 * 60 * 60 * 1000;
    this.membersTtlMs = deps.membersTtlMs ?? 5 * 60 * 1000;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Routes a hit on link `inviteLinkId`. `sourceLabel` is an OPAQUE label (default
   * = the link's source). Records the click (invite_click_event) with the outcome.
   */
  async route(
    accountId: string,
    inviteLinkId: string,
    sourceLabel?: string | null,
  ): Promise<RoutingOutcome> {
    // 1. Load the link and validate it is routable (active).
    const link = await withAccount(
      accountId,
      (tx) =>
        tx.inviteLink.findUnique({
          where: { id: inviteLinkId },
          select: { id: true, state: true, sourceLabel: true },
        }),
      this.db,
    );
    if (!link || link.state !== "active") {
      return { type: "link_invalid" };
    }
    const source = sourceLabel ?? link.sourceLabel ?? null;

    // 2. Routing loop: reserve the best eligible group; if the send (reading the
    //    invite) fails as full/ineligible, mark that group as exhausted and try
    //    the next. Terminates in "routed" or "no_group".
    const excluded = new Set<string>();
    for (;;) {
      const groupId = await this.reserveBestGroup(accountId, inviteLinkId, excluded);
      if (!groupId) {
        await this.registerClick(accountId, inviteLinkId, source, null, true);
        // NOTIF: `captacao_sem_grupo` (invite click with no eligible group =
        // capacity exhausted) is in the docs (metricas L16, roteador L16) but has
        // NO matching type in the catalog of 12 (tipos.ts). No emitter for now —
        // define the type in the enum/catalog (entity=link_convite, severity
        // warning) and then wire it here: notif.emit({type:'captacao_sem_grupo',
        // entityRef: inviteLinkId}). Deferred to the catalog+integration phase.
        return { type: "no_group" };
      }

      const inviteCode = await this.obtainInviteCode(accountId, groupId);
      if (!inviteCode) {
        // Group became ineligible (no admin chip / persistently revoked code).
        // Return the reserved space and exclude it from this round.
        await this.returnSpace(accountId, inviteLinkId, groupId);
        excluded.add(groupId);
        continue;
      }

      await this.registerClick(accountId, inviteLinkId, source, groupId, false);
      return {
        type: "routed",
        groupId: groupId as GroupId,
        inviteCode,
        url: inviteUrl(inviteCode),
      };
    }
  }

  /**
   * Atomic OPTIMISTIC RESERVATION: among the link's groups with estimated_space>0
   * (and not excluded this round), picks the one with the MOST space (least full)
   * and decrements it by 1 — all in a single guarded UPDATE. Returns the chosen
   * group or null (all full/excluded). The subselect with `FOR UPDATE SKIP LOCKED`
   * serializes concurrent hits without deadlock.
   */
  private async reserveBestGroup(
    accountId: string,
    inviteLinkId: string,
    excluded: Set<string>,
  ): Promise<string | null> {
    const excludedArr = [...excluded];
    return withAccount(
      accountId,
      async (tx) => {
        // Step 1: atomic LOCK of the best candidate (SELECT ... FOR UPDATE SKIP
        // LOCKED LIMIT 1) as its OWN statement. SKIP LOCKED makes concurrent hits
        // skip the row already locked by another and fall through to the next group
        // with space — distributing without blocking or overflowing. (Embedding the
        // SELECT in the FROM of an UPDATE lets the subselect lock and the UPDATE
        // re-lock collide so SKIP LOCKED "skips to empty"; splitting into 2
        // statements avoids that.)
        const choice = await tx.$queryRaw<{ group_id: string }[]>`
          SELECT clg.group_id AS group_id
            FROM invite_link_group clg
            JOIN group g ON g.id = clg.group_id
           WHERE clg.invite_link_id = ${inviteLinkId}::text
             AND clg.estimated_space > 0
             -- INVITE-CLICK ROUTING — a DIFFERENT, intentionally LOOSER predicate
             -- than the dispatch-target rule (@divulga/contracts isGroupEligible):
             -- it ACCEPTS membership='discovered' (a not-yet-promoted group can
             -- still receive a redirected click). So we do NOT use isGroupEligible
             -- here — we keep state=active + membership NOT IN (full/ineligible/left).
             AND g.state = 'active'
             AND g.membership NOT IN ('full', 'ineligible', 'left')
             AND NOT (clg.group_id = ANY(${excludedArr}::text[]))
           ORDER BY clg.estimated_space DESC, clg.group_id
           FOR UPDATE OF clg SKIP LOCKED
           LIMIT 1
        `;
        const groupId = choice[0]?.group_id;
        if (!groupId) return null;

        // Step 2: decrement the locked group's space (optimistic reservation consummated).
        await tx.inviteLinkGroup.update({
          where: { inviteLinkId_groupId: { inviteLinkId, groupId } },
          data: { estimatedSpace: { decrement: 1 } },
        });
        return groupId;
      },
      this.db,
    );
  }

  /** Returns 1 slot to the estimated space (rollback of an unconsummated reservation). */
  private async returnSpace(
    accountId: string,
    inviteLinkId: string,
    groupId: string,
  ): Promise<void> {
    await withAccount(
      accountId,
      (tx) =>
        tx.inviteLinkGroup.updateMany({
          where: { inviteLinkId, groupId },
          data: { estimatedSpace: { increment: 1 } },
        }),
      this.db,
    );
  }

  /**
   * RECONCILES the estimated space from the cached member count (group.members_count,
   * read via groupMetadata). Does NOT run on the click path — it is called OUT OF
   * BAND by the worker that re-reads membership (on demand / TTL), exactly when a
   * fresh snapshot arrives. Keeping it off the click path is what preserves the
   * optimistic reservation: the click only does the guarded atomic decrement, never
   * re-inflating the space underneath a concurrent reservation.
   *
   * Reconciles only the groups whose member read is newer than `membersTtlMs`
   * (fresh snapshot => becomes the truth); groups with a stale snapshot are left
   * intact (preserving the estimate decremented by clicks). Idempotent: reapplying
   * the same snapshot yields the same space. Returns how many groups were reconciled.
   */
  async reconcileSpace(accountId: string, inviteLinkId: string): Promise<number> {
    const now = this.now();
    const freshLimit = new Date(now.getTime() - this.membersTtlMs);

    return withAccount(
      accountId,
      async (tx) => {
        const groups = await tx.inviteLinkGroup.findMany({
          where: { inviteLinkId },
          select: {
            groupId: true,
            group: { select: { membersCount: true, membersCountReadAt: true } },
          },
        });

        let n = 0;
        for (const g of groups) {
          const readAt = g.group.membersCountReadAt;
          if (!readAt || readAt < freshLimit) continue;
          const space = seedSpace(this.memberLimit, g.group.membersCount);
          await tx.inviteLinkGroup.update({
            where: { inviteLinkId_groupId: { inviteLinkId, groupId: g.groupId } },
            data: { estimatedSpace: space },
          });
          n++;
        }
        return n;
      },
      this.db,
    );
  }

  /**
   * The group's invite code, from cache (TTL) or re-read via admin chip (transport)
   * and cached. Returns null if the group cannot supply a code (ineligible).
   * Re-fetches when: no cache, cache expired, or cache marked invalid.
   */
  private async obtainInviteCode(accountId: string, groupId: string): Promise<string | null> {
    const now = this.now();
    const freshLimit = new Date(now.getTime() - this.inviteTtlMs);

    const cache = await withAccount(
      accountId,
      (tx) =>
        tx.groupInviteCache.findUnique({
          where: { groupId },
          select: { inviteCode: true, readAt: true, valid: true },
        }),
      this.db,
    );

    if (cache && cache.valid && cache.readAt >= freshLimit) {
      return cache.inviteCode;
    }

    // Cache missing/expired/invalid → re-read via transport (admin chip).
    let code: string;
    try {
      code = await this.transport.readInviteCode(groupId);
    } catch {
      // No operable admin chip or the read failed outright → ineligible.
      await this.markInviteInvalid(accountId, groupId);
      return null;
    }

    await this.refreshInviteCode(accountId, groupId, code);
    return code;
  }

  private async markInviteInvalid(accountId: string, groupId: string): Promise<void> {
    // Tombstone (valid=false): record ineligibility even when there was never a cache
    // (the 1st read already failed). Preserves the old code for auditing; the
    // valid=false flag is what matters for the re-fetch.
    await this.refreshInviteCode(accountId, groupId, null);
  }

  /**
   * Writes the group's invite-code cache — the SINGLE owner of group_invite_cache
   * writes. A fresh `code` → valid=true; `code=null` → a valid=false tombstone
   * (ineligible until an admin chip reappears). Reused by the worker's cache
   * scheduler so it no longer upserts the table raw.
   */
  async refreshInviteCode(
    accountId: string,
    groupId: string,
    code: string | null,
  ): Promise<void> {
    const now = this.now();
    await withAccount(
      accountId,
      (tx) =>
        code !== null
          ? tx.groupInviteCache.upsert({
              where: { groupId },
              update: { inviteCode: code, readAt: now, valid: true },
              create: { groupId, accountId, inviteCode: code, readAt: now, valid: true },
            })
          : tx.groupInviteCache.upsert({
              where: { groupId },
              update: { valid: false },
              create: { groupId, accountId, inviteCode: "", readAt: now, valid: false },
            }),
      this.db,
    );
  }

  /** The invite links currently serving a group (for space reconciliation). */
  async linksServingGroup(
    accountId: string,
    groupId: string,
  ): Promise<Array<{ inviteLinkId: string }>> {
    return withAccount(
      accountId,
      (tx) =>
        tx.inviteLinkGroup.findMany({
          where: { groupId },
          select: { inviteLinkId: true },
        }),
      this.db,
    );
  }

  private async registerClick(
    accountId: string,
    inviteLinkId: string,
    sourceLabel: string | null,
    routedToGroupId: string | null,
    noEligibleGroup: boolean,
  ): Promise<void> {
    await withAccount(
      accountId,
      (tx) =>
        tx.inviteClickEvent.create({
          data: {
            id: randomUUID(),
            accountId,
            inviteLinkId,
            sourceLabel,
            routedToGroupId,
            noEligibleGroup,
            ts: this.now(),
          },
        }),
      this.db,
    );
  }
}
