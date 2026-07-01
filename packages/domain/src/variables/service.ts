// VARIABLES service — the single OWNER of the variable table (per-account CRUD,
// soft-delete). Mirrors inventory/ + coupons/: impure ops behind one interface, all under
// withAccount (RLS); NOBODY else touches the table. The name is normalized + validated via
// @divulga/contracts; the per-account UNIQUE(name) is enforced (no two $cta). The pure
// draw (drawVariableValue) lives in contracts. Wired into the Variáveis screen + assembly.

import type { PrismaClient, Prisma } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";
import {
  normalizeVariableName,
  cleanVariableValues,
  validateVariableConfig,
  type VariableConfig,
} from "@divulga/contracts";

import { rowToVariable, rowToConfig, type VariableItem } from "./shape.js";

const ITEM_SELECT = {
  id: true,
  name: true,
  values: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface VariableInput {
  name: string;
  values: string[];
}

export interface ListVariablesOpts {
  cursor?: string;
  limit?: number;
  search?: string;
}

function isUniqueConflict(e: unknown): boolean {
  return (
    typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002"
  );
}

/** Active (non-archived) variables, alphabetical by name ($name keys). Keyset pagination. */
export async function listVariables(
  accountId: string,
  opts: ListVariablesOpts = {},
  client: PrismaClient = prismaSingleton,
): Promise<{ items: VariableItem[]; nextCursor?: string }> {
  const limit = opts.limit ?? 50;
  const search = opts.search?.trim();
  const rows = await withAccount(
    accountId,
    (tx) =>
      tx.variable.findMany({
        where: {
          accountId,
          archivedAt: null,
          ...(search ? { name: { contains: search, mode: "insensitive" as const } } : {}),
        },
        select: ITEM_SELECT,
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: limit + 1,
        ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
      }),
    client,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: page.map(rowToVariable),
    nextCursor: hasMore ? page[page.length - 1]!.id : undefined,
  };
}

export async function getVariable(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
): Promise<VariableItem | null> {
  const row = await withAccount(
    accountId,
    (tx) => tx.variable.findUnique({ where: { id }, select: ITEM_SELECT }),
    client,
  );
  return row ? rowToVariable(row) : null;
}

export async function createVariable(
  accountId: string,
  input: VariableInput,
  client: PrismaClient = prismaSingleton,
): Promise<VariableItem> {
  const name = normalizeVariableName(input.name);
  const values = cleanVariableValues(input.values);
  const v = validateVariableConfig({ name, values });
  if (!v.valid) throw new Error(`variável inválida: ${v.reason}`);
  try {
    const row = await withAccount(
      accountId,
      (tx) => tx.variable.create({ data: { accountId, name, values }, select: ITEM_SELECT }),
      client,
    );
    return rowToVariable(row);
  } catch (e) {
    if (isUniqueConflict(e)) throw new Error(`já existe a variável $${name}`);
    throw e;
  }
}

export async function updateVariable(
  accountId: string,
  id: string,
  patch: Partial<VariableInput>,
  client: PrismaClient = prismaSingleton,
): Promise<VariableItem> {
  return withAccount(
    accountId,
    async (tx) => {
      const current = await tx.variable.findUnique({ where: { id }, select: ITEM_SELECT });
      if (!current) throw new Error("variável não encontrada");
      const name =
        patch.name !== undefined ? normalizeVariableName(patch.name) : current.name;
      const values =
        patch.values !== undefined ? cleanVariableValues(patch.values) : current.values;
      const v = validateVariableConfig({ name, values });
      if (!v.valid) throw new Error(`variável inválida: ${v.reason}`);
      try {
        const row = await tx.variable.update({
          where: { id },
          data: { name, values },
          select: ITEM_SELECT,
        });
        return rowToVariable(row);
      } catch (e) {
        if (isUniqueConflict(e)) throw new Error(`já existe a variável $${name}`);
        throw e;
      }
    },
    client,
  );
}

/** Soft-delete (NUNCA hard-delete). Idempotent + RLS-scoped. */
export async function archiveVariable(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    (tx) =>
      tx.variable.updateMany({
        where: { id, accountId, archivedAt: null },
        data: { archivedAt: new Date() },
      }),
    client,
  );
}

/** READ SEAM (within an existing RLS tx): the account's active variables → the pure
 *  VariableConfig[] the draw consumes. Every active variable applies to every send.
 *  Keeps the variable-table SQL in this module — the snapshot + editor preview read here. */
export async function activeVariableConfigs(
  tx: Prisma.TransactionClient,
  accountId: string,
): Promise<VariableConfig[]> {
  const rows = await tx.variable.findMany({
    where: { accountId, archivedAt: null },
    select: ITEM_SELECT,
  });
  return rows.map(rowToConfig);
}
