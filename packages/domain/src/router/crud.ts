// invite_link CRUD — UNLIMITED links, each with its own subset of groups.
//
// data-model conventions: never hard-delete (archive = logical tombstone); state
// {active,disabled,archived}; everything under RLS via withAccount. The N:N
// invite_link ↔ group lives in invite_link_group, carrying account_id (RLS) and
// estimated_space (the optimistic reservation). estimated_space is SEEDED at insert
// from the group's cached member count (limit − members) so a brand-new link/group
// ROUTES IMMEDIATELY instead of waiting for the periodic reconcile; each served hit
// decrements it and the reconcile reconverges it against the member truth.

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";
import { seedSpace, diffGroupSet } from "@divulga/contracts";

import {
  DEFAULT_MEMBER_LIMIT,
  InviteLinkError,
  type InviteLinkView,
  type InviteLinkDetail,
  type InviteLinkListItem,
  type ListInviteLinksOpts,
  type ListInviteLinksResult,
  type CreateInviteLinkInput,
  type UpdateInviteLinkPatch,
} from "./types.js";

type Tx = Parameters<Parameters<typeof withAccount>[1]>[0];

export interface InviteLinkStoreDeps {
  db: PrismaClient;
  /** Member limit per group used to SEED estimated_space. Default 1024. */
  memberLimit?: number;
}

export class InviteLinkStore {
  private readonly db: PrismaClient;
  private readonly memberLimit: number;

  constructor(deps: InviteLinkStoreDeps) {
    this.db = deps.db;
    this.memberLimit = deps.memberLimit ?? DEFAULT_MEMBER_LIMIT;
  }

  /** Creates a link with its subset of groups (seeding estimated_space). */
  async create(accountId: string, input: CreateInviteLinkInput): Promise<InviteLinkView> {
    const target = dedup(input.groupIds);
    return withAccount(
      accountId,
      async (tx) => {
        // slug is the PK → a collision becomes a typed error (friendly CONFLICT).
        const clash = await tx.inviteLink.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (clash) throw new InviteLinkError("slug_taken", "slug já em uso.");

        const space = await this.seedSpaces(tx, target); // also validates ownership
        await tx.inviteLink.create({
          data: {
            id: input.id,
            accountId,
            name: input.name,
            criterion: input.criterion ?? "least_full",
            sourceLabel: input.sourceLabel ?? null,
            landingMode: input.landingMode ?? false,
            groups: {
              create: target.map((groupId) => ({
                accountId,
                groupId,
                estimatedSpace: space.get(groupId) ?? this.memberLimit,
              })),
            },
          },
        });
        return (await load(tx, input.id))!;
      },
      this.db,
    );
  }

  /** Reads a link (with groups + click total). null if nonexistent. */
  async get(accountId: string, id: string): Promise<InviteLinkDetail | null> {
    return withAccount(
      accountId,
      async (tx) => {
        const row = await tx.inviteLink.findUnique({
          where: { id },
          include: {
            groups: { select: { groupId: true } },
            _count: { select: { clicks: true } },
          },
        });
        return row ? toDetail(row) : null;
      },
      this.db,
    );
  }

  /** Lists the account's links (keyset; default: only non-archived). */
  async list(accountId: string, opts: ListInviteLinksOpts = {}): Promise<ListInviteLinksResult> {
    const limit = opts.limit ?? 50;
    return withAccount(
      accountId,
      async (tx) => {
        const rows = await tx.inviteLink.findMany({
          where: opts.includeArchived ? {} : { state: { not: "archived" } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: limit + 1,
          ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
          include: {
            // groupsCount counts only ROUTABLE (active) groups — inert ones left
            // dangling by a group disable must NOT inflate the column (bug 4.4).
            _count: {
              select: { groups: { where: { group: { state: "active" } } }, clicks: true },
            },
          },
        });
        const hasMore = rows.length > limit;
        const slice = hasMore ? rows.slice(0, limit) : rows;
        return {
          items: slice.map(toListItem),
          nextCursor: hasMore ? slice[slice.length - 1]!.id : undefined,
        };
      },
      this.db,
    );
  }

  /**
   * Read-only peek of the group to SHOW on the landing page (NO reservation): the
   * link's active group with the most estimated space — the one a click would most
   * likely route to. Returns its display name + member count, or null. Used by the
   * redirector (real landing) and the API (in-app preview).
   */
  async peekLandingGroup(
    accountId: string,
    inviteLinkId: string,
  ): Promise<{ groupName: string; members: number | null } | null> {
    return withAccount(
      accountId,
      async (tx) => {
        const row = await tx.inviteLinkGroup.findFirst({
          where: { inviteLinkId, group: { state: "active" } },
          orderBy: { estimatedSpace: "desc" },
          select: { group: { select: { subject: true, membersCount: true } } },
        });
        return row
          ? { groupName: row.group.subject, members: row.group.membersCount }
          : null;
      },
      this.db,
    );
  }

  /** Renames / changes criterion / source (config only — no group set). */
  async update(
    accountId: string,
    id: string,
    patch: UpdateInviteLinkPatch,
  ): Promise<InviteLinkView | null> {
    return this.updateWithGroups(accountId, id, patch);
  }

  /**
   * Config patch + (optional) group re-sync, in ONE tx. When `groupIds` is given it
   * REPLACES the set via the diff in {@link applyGroups} (preserving estimated_space
   * of the groups that stay — the API's old delete-all+recreate reset it, bug 4.3).
   */
  async updateWithGroups(
    accountId: string,
    id: string,
    patch: UpdateInviteLinkPatch,
    groupIds?: string[],
  ): Promise<InviteLinkView | null> {
    return withAccount(
      accountId,
      async (tx) => {
        if (groupIds) await this.applyGroups(tx, accountId, id, groupIds);
        await tx.inviteLink.update({
          where: { id },
          data: {
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.criterion !== undefined ? { criterion: patch.criterion } : {}),
            ...(patch.sourceLabel !== undefined ? { sourceLabel: patch.sourceLabel } : {}),
            ...(patch.landingMode !== undefined ? { landingMode: patch.landingMode } : {}),
          },
        });
        return load(tx, id);
      },
      this.db,
    );
  }

  /**
   * Sets EXACTLY the link's set of groups (replaces). Removes those that left,
   * inserts the new ones (with account_id + seeded space), keeps the existing ones
   * (preserving their estimated_space).
   */
  async setGroups(
    accountId: string,
    id: string,
    groupIds: string[],
  ): Promise<InviteLinkView | null> {
    return withAccount(
      accountId,
      async (tx) => {
        await this.applyGroups(tx, accountId, id, groupIds);
        await tx.inviteLink.update({ where: { id }, data: {} }); // touch updated_at
        return load(tx, id);
      },
      this.db,
    );
  }

  /** Enables (state=active, clears disabled_at). */
  async enable(accountId: string, id: string): Promise<InviteLinkView | null> {
    return this.setState(accountId, id, "active");
  }

  /** Disables (state=disabled) — doesn't route, but doesn't vanish. */
  async disable(accountId: string, id: string): Promise<InviteLinkView | null> {
    return this.setState(accountId, id, "disabled");
  }

  /** Archives (logical tombstone). NEVER hard-delete. */
  async archive(accountId: string, id: string): Promise<InviteLinkView | null> {
    return this.setState(accountId, id, "archived");
  }

  // ── internals ────────────────────────────────────────────────────────────────

  private async setState(
    accountId: string,
    id: string,
    state: "active" | "disabled" | "archived",
  ): Promise<InviteLinkView | null> {
    return withAccount(
      accountId,
      async (tx) => {
        const now = new Date();
        await tx.inviteLink.update({
          where: { id },
          data: {
            state,
            disabledAt: state === "disabled" ? now : null,
            archivedAt: state === "archived" ? now : null,
          },
        });
        return load(tx, id);
      },
      this.db,
    );
  }

  /** Diff-applies a target group set: drop left-overs, insert new (seeded), keep rest. */
  private async applyGroups(
    tx: Tx,
    accountId: string,
    inviteLinkId: string,
    groupIds: string[],
  ): Promise<void> {
    const current = await tx.inviteLinkGroup.findMany({
      where: { inviteLinkId },
      select: { groupId: true },
    });
    const { remove, insert } = diffGroupSet(
      current.map((g) => g.groupId),
      groupIds,
    );

    if (remove.length > 0) {
      await tx.inviteLinkGroup.deleteMany({
        where: { inviteLinkId, groupId: { in: remove } },
      });
    }
    if (insert.length > 0) {
      const space = await this.seedSpaces(tx, insert); // validates ownership of the NEW ones
      await tx.inviteLinkGroup.createMany({
        data: insert.map((groupId) => ({
          inviteLinkId,
          accountId,
          groupId,
          estimatedSpace: space.get(groupId) ?? this.memberLimit,
        })),
      });
    }
  }

  /**
   * Loads the seed space for each group (limit − members) AND validates ownership:
   * under withAccount RLS, only the account's groups are visible, so a foreign/unknown
   * groupId is absent from the result → we reject with `invalid_groups`.
   */
  private async seedSpaces(tx: Tx, groupIds: string[]): Promise<Map<string, number>> {
    if (groupIds.length === 0) return new Map();
    const rows = await tx.group.findMany({
      where: { id: { in: groupIds } },
      select: { id: true, membersCount: true },
    });
    if (rows.length !== new Set(groupIds).size) {
      throw new InviteLinkError(
        "invalid_groups",
        "um ou mais grupos não pertencem a esta conta.",
      );
    }
    return new Map(rows.map((g) => [g.id, seedSpace(this.memberLimit, g.membersCount)]));
  }
}

function dedup(ids: string[]): string[] {
  return [...new Set(ids)];
}

async function load(tx: Tx, id: string): Promise<InviteLinkView | null> {
  const row = await tx.inviteLink.findUnique({
    where: { id },
    include: { groups: { select: { groupId: true } } },
  });
  return row ? toView(row) : null;
}

interface LinkRow {
  id: string;
  name: string;
  criterion: string;
  sourceLabel: string | null;
  state: string;
  landingMode: boolean;
  createdAt: Date;
  updatedAt: Date;
  disabledAt: Date | null;
  archivedAt: Date | null;
}

function toView(row: LinkRow & { groups: { groupId: string }[] }): InviteLinkView {
  return {
    id: row.id,
    name: row.name,
    criterion: row.criterion as "least_full",
    sourceLabel: row.sourceLabel,
    state: row.state as InviteLinkView["state"],
    groupIds: row.groups.map((g) => g.groupId),
    landingMode: row.landingMode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    disabledAt: row.disabledAt,
    archivedAt: row.archivedAt,
  };
}

function toDetail(
  row: LinkRow & { groups: { groupId: string }[]; _count: { clicks: number } },
): InviteLinkDetail {
  return { ...toView(row), clicksTotal: row._count.clicks };
}

function toListItem(
  row: LinkRow & { _count: { groups: number; clicks: number } },
): InviteLinkListItem {
  return {
    id: row.id,
    name: row.name,
    criterion: row.criterion as "least_full",
    sourceLabel: row.sourceLabel,
    state: row.state as InviteLinkListItem["state"],
    landingMode: row.landingMode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    disabledAt: row.disabledAt,
    archivedAt: row.archivedAt,
    groupsCount: row._count.groups,
    clicksTotal: row._count.clicks,
  };
}
