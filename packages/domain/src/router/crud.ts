// invite_link CRUD — UNLIMITED links, each with its own subset of groups.
//
// data-model conventions: never hard-delete (archive = logical tombstone); state
// {active,disabled,archived}; everything under RLS via withAccount. The N:N
// invite_link ↔ group lives in invite_link_group (with estimated_space for the
// optimistic reservation, initialized at 0 — recomputed on the 1st routing).

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";

import type {
  InviteLinkView,
  CreateInviteLinkInput,
} from "./types.js";

export interface InviteLinkStoreDeps {
  db: PrismaClient;
}

export class InviteLinkStore {
  private readonly db: PrismaClient;

  constructor(deps: InviteLinkStoreDeps) {
    this.db = deps.db;
  }

  /** Creates a link with its subset of groups. */
  async create(accountId: string, input: CreateInviteLinkInput): Promise<InviteLinkView> {
    return withAccount(
      accountId,
      async (tx) => {
        await tx.inviteLink.create({
          data: {
            id: input.id,
            accountId,
            name: input.name,
            criterion: input.criterion ?? "least_full",
            sourceLabel: input.sourceLabel ?? null,
            groups: {
              create: dedup(input.groupIds).map((groupId) => ({ groupId })),
            },
          },
        });
        return (await load(tx, input.id))!;
      },
      this.db,
    );
  }

  /** Reads a link (with groups). null if nonexistent. */
  async get(accountId: string, id: string): Promise<InviteLinkView | null> {
    return withAccount(accountId, (tx) => load(tx, id), this.db);
  }

  /** Lists the account's links (default: only non-archived). */
  async list(
    accountId: string,
    opts: { includeArchived?: boolean } = {},
  ): Promise<InviteLinkView[]> {
    return withAccount(
      accountId,
      async (tx) => {
        const rows = await tx.inviteLink.findMany({
          where: opts.includeArchived ? {} : { state: { not: "archived" } },
          include: { groups: { select: { groupId: true } } },
          orderBy: { createdAt: "asc" },
        });
        return rows.map(toView);
      },
      this.db,
    );
  }

  /** Renames / changes criterion / changes the default source. */
  async update(
    accountId: string,
    id: string,
    patch: { name?: string; criterion?: "least_full"; sourceLabel?: string | null },
  ): Promise<InviteLinkView | null> {
    return withAccount(
      accountId,
      async (tx) => {
        await tx.inviteLink.update({
          where: { id },
          data: {
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.criterion !== undefined ? { criterion: patch.criterion } : {}),
            ...(patch.sourceLabel !== undefined ? { sourceLabel: patch.sourceLabel } : {}),
          },
        });
        return load(tx, id);
      },
      this.db,
    );
  }

  /**
   * Sets EXACTLY the link's set of groups (replaces). Removes those that left,
   * inserts the new ones, keeps the existing ones (preserving estimated_space).
   */
  async setGroups(
    accountId: string,
    id: string,
    groupIds: string[],
  ): Promise<InviteLinkView | null> {
    const target = dedup(groupIds);
    return withAccount(
      accountId,
      async (tx) => {
        const current = await tx.inviteLinkGroup.findMany({
          where: { inviteLinkId: id },
          select: { groupId: true },
        });
        const currentSet = new Set(current.map((g) => g.groupId));
        const targetSet = new Set(target);

        const remove = current.filter((g) => !targetSet.has(g.groupId)).map((g) => g.groupId);
        const insert = target.filter((g) => !currentSet.has(g));

        if (remove.length > 0) {
          await tx.inviteLinkGroup.deleteMany({
            where: { inviteLinkId: id, groupId: { in: remove } },
          });
        }
        if (insert.length > 0) {
          await tx.inviteLinkGroup.createMany({
            data: insert.map((groupId) => ({ inviteLinkId: id, groupId })),
          });
        }
        // touches the link's updated_at.
        await tx.inviteLink.update({ where: { id }, data: {} });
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
}

function dedup(ids: string[]): string[] {
  return [...new Set(ids)];
}

async function load(
  tx: Parameters<Parameters<typeof withAccount>[1]>[0],
  id: string,
): Promise<InviteLinkView | null> {
  const row = await tx.inviteLink.findUnique({
    where: { id },
    include: { groups: { select: { groupId: true } } },
  });
  return row ? toView(row) : null;
}

function toView(row: {
  id: string;
  name: string;
  criterion: string;
  sourceLabel: string | null;
  state: string;
  groups: { groupId: string }[];
}): InviteLinkView {
  return {
    id: row.id,
    name: row.name,
    criterion: row.criterion as "least_full",
    sourceLabel: row.sourceLabel,
    state: row.state as InviteLinkView["state"],
    groupIds: row.groups.map((g) => g.groupId),
  };
}
