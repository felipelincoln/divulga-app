// CRUD de convite_link — links ILIMITADOS, cada um com seu subconjunto de grupos.
//
// Convenções do data-model: nunca hard-delete (arquivar = tombstone lógico);
// estado {ativo,desabilitado,arquivado}; tudo sob RLS via withConta. O N:N
// convite_link ↔ grupo vive em convite_link_grupo (com espaco_estimado p/ a
// reserva otimista, inicializado em 0 — recalculado no 1º roteamento).

import type { PrismaClient } from "@divulga/db";
import { withAccount } from "@divulga/db";

import type {
  InviteLinkView,
  CreateInviteLinkInput,
} from "./tipos.js";

export interface InviteLinkStoreDeps {
  db: PrismaClient;
}

export class InviteLinkStore {
  private readonly db: PrismaClient;

  constructor(deps: InviteLinkStoreDeps) {
    this.db = deps.db;
  }

  /** Cria um link com seu subconjunto de grupos. */
  async create(accountId: string, input: CreateInviteLinkInput): Promise<InviteLinkView> {
    return withAccount(
      accountId,
      async (tx) => {
        await tx.inviteLink.create({
          data: {
            id: input.id,
            accountId,
            name: input.name,
            criterion: input.criterion ?? "menos_cheio",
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

  /** Lê um link (com grupos). null se inexistente. */
  async get(accountId: string, id: string): Promise<InviteLinkView | null> {
    return withAccount(accountId, (tx) => load(tx, id), this.db);
  }

  /** Lista os links da conta (default: só não-arquivados). */
  async list(
    accountId: string,
    opts: { includeArchived?: boolean } = {},
  ): Promise<InviteLinkView[]> {
    return withAccount(
      accountId,
      async (tx) => {
        const rows = await tx.inviteLink.findMany({
          where: opts.includeArchived ? {} : { state: { not: "arquivado" } },
          include: { groups: { select: { groupId: true } } },
          orderBy: { createdAt: "asc" },
        });
        return rows.map(toView);
      },
      this.db,
    );
  }

  /** Renomeia / troca critério / troca origem default. */
  async update(
    accountId: string,
    id: string,
    patch: { name?: string; criterion?: "menos_cheio"; sourceLabel?: string | null },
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
   * Define EXATAMENTE o conjunto de grupos do link (substitui). Remove os que
   * saíram, insere os novos, mantém os existentes (preservando espaco_estimado).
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
        const atuaisSet = new Set(current.map((g) => g.groupId));
        const alvoSet = new Set(target);

        const remove = current.filter((g) => !alvoSet.has(g.groupId)).map((g) => g.groupId);
        const insert = target.filter((g) => !atuaisSet.has(g));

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
        // toca atualizado_em do link.
        await tx.inviteLink.update({ where: { id }, data: {} });
        return load(tx, id);
      },
      this.db,
    );
  }

  /** Habilita (estado=ativo, limpa desabilitado_em). */
  async enable(accountId: string, id: string): Promise<InviteLinkView | null> {
    return this.setState(accountId, id, "ativo");
  }

  /** Desabilita (estado=desabilitado) — não roteia, mas não some. */
  async disable(accountId: string, id: string): Promise<InviteLinkView | null> {
    return this.setState(accountId, id, "desabilitado");
  }

  /** Arquiva (tombstone lógico). NUNCA hard-delete. */
  async archive(accountId: string, id: string): Promise<InviteLinkView | null> {
    return this.setState(accountId, id, "arquivado");
  }

  private async setState(
    accountId: string,
    id: string,
    state: "ativo" | "desabilitado" | "arquivado",
  ): Promise<InviteLinkView | null> {
    return withAccount(
      accountId,
      async (tx) => {
        const now = new Date();
        await tx.inviteLink.update({
          where: { id },
          data: {
            state,
            disabledAt: state === "desabilitado" ? now : null,
            archivedAt: state === "arquivado" ? now : null,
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
    criterion: row.criterion as "menos_cheio",
    sourceLabel: row.sourceLabel,
    state: row.state as InviteLinkView["estado"],
    groupIds: row.groups.map((g) => g.groupId),
  };
}
