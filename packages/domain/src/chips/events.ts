// CHIP EVENTS — the per-chip ACTIVITY log (the Registros screen). The single writer +
// read surface for chip_event. Events are emitted from the worker's seams (session
// transitions, membership sync, sends, warmup, lifecycle) so the user can see WHY a chip
// dropped. WRITE is BEST-EFFORT (never throws — logging must never break dispatch).

import type { PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";

/** Mirrors the Prisma ChipEventType enum (string-compatible). */
export type ChipEventType =
  | "session_open"
  | "session_qr"
  | "session_reconnect"
  | "session_drop"
  | "session_logged_out"
  | "session_parked"
  | "membership_sync"
  | "group_left"
  | "send"
  | "warmup_step"
  | "limit_reached"
  | "config_change"
  | "enabled"
  | "disabled";

export interface RecordChipEventInput {
  chipId: string;
  type: ChipEventType;
  /** Human-readable context (drop code, warmup day, group name…). */
  detail?: string | null;
  /** Set for group-scoped events (group_left, etc.). */
  groupId?: string | null;
}

/**
 * Appends a chip event. BEST-EFFORT: swallows + logs any error so a logging hiccup can
 * NEVER break the dispatch path that emits it.
 */
export async function recordChipEvent(
  accountId: string,
  input: RecordChipEventInput,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  try {
    await withAccount(
      accountId,
      (tx) =>
        tx.chipEvent.create({
          data: {
            accountId,
            chipId: input.chipId,
            type: input.type,
            detail: input.detail ?? null,
            groupId: input.groupId ?? null,
          },
        }),
      client,
    );
  } catch (e) {
    console.error("[chips.events] recordChipEvent failed", e);
  }
}

export interface ChipEventRow {
  id: string;
  chipId: string;
  chipLabel: string;
  type: ChipEventType;
  detail: string | null;
  groupId: string | null;
  /** Resolved group subject for group-scoped events (e.g. the target of a send). */
  groupName: string | null;
  ts: Date;
}

/**
 * Recent chip events, newest first, keyset-paginated. uuid7 ids are time-ordered, so
 * ordering by id desc == newest-first. Optionally filtered to one chip.
 */
export async function listChipEvents(
  accountId: string,
  opts: {
    chipIds?: string[];
    types?: ChipEventType[];
    cursor?: string;
    limit?: number;
  } = {},
  client: PrismaClient = prismaSingleton,
): Promise<{ items: ChipEventRow[]; nextCursor?: string }> {
  const limit = Math.min(opts.limit ?? 50, 200);
  const { rows, names } = await withAccount(
    accountId,
    async (tx) => {
      const rows = await tx.chipEvent.findMany({
        where: {
          accountId,
          ...(opts.chipIds?.length ? { chipId: { in: opts.chipIds } } : {}),
          ...(opts.types?.length ? { type: { in: opts.types } } : {}),
        },
        orderBy: { id: "desc" },
        take: limit + 1,
        ...(opts.cursor && { cursor: { id: opts.cursor }, skip: 1 }),
        select: {
          id: true,
          chipId: true,
          type: true,
          detail: true,
          groupId: true,
          ts: true,
          chip: { select: { label: true } },
        },
      });
      // Resolve group subjects for the page's group-scoped events (one extra query).
      const groupIds = [...new Set(rows.map((r) => r.groupId).filter(Boolean))] as string[];
      const groups = groupIds.length
        ? await tx.group.findMany({ where: { id: { in: groupIds } }, select: { id: true, subject: true } })
        : [];
      return { rows, names: new Map(groups.map((g) => [g.id, g.subject])) };
    },
    client,
  );
  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const items: ChipEventRow[] = sliced.map(({ chip, ...r }) => ({
    ...r,
    chipLabel: chip.label,
    groupName: r.groupId ? (names.get(r.groupId) ?? null) : null,
  }));
  return {
    items,
    nextCursor: hasMore ? items[items.length - 1]!.id : undefined,
  };
}

// GC: chip events are pruned at 30d by the worker's startGcScheduler (same rolling
// window as member_event / click_event), not from here.
