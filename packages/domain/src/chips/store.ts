// CHIP STORE — the single OWNER of the `chip` + `chip_auth` tables (write + read).
//
// Mirrors groups/service.ts (makeGroupLifecycle) and inventory/service.ts: the chip
// RECORD lifecycle (create/update/enable/disable/archive) + the connection DB seams
// (markConnecting/discardSessionCred, the persisted half of connect/logout) + the
// read surface (listChips/getChip + chipHealthRows) live HERE behind one interface;
// the tRPC router is a thin caller and NOBODY reaches the chip tables directly. The
// dispatch RUNTIME (runner/reaper/session/cadence) is a SEPARATE concern — this is the
// record owner, not the engine.
//
// PURE rules (seedEffectiveLimit, warmupRampState) come from @divulga/contracts.

import type { PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withAccount } from "@divulga/db";
import {
  seedEffectiveLimit,
  warmupRampState,
  GROUP_ELIGIBLE,
  type SessionState,
} from "@divulga/contracts";

import { dayInTz } from "./balance.js";
import { warmupCurve, daysElapsed, RAMP_DAYS } from "./ramp.js";
import { Assigner } from "./assigner.js";
import { recordChipEvent } from "./events.js";
// deleteChip cascades the group.primary_chip_id mirror; the `group` table is owned by the
// groups module, so the clear goes through its seam (chips → groups).
import { clearGroupPrimaryChipForChip } from "../groups/record.js";

const DEFAULT_TZ = "America/Sao_Paulo";

/**
 * After a lifecycle change that alters which chips are ELIGIBLE (enable/disable/archive),
 * recompute the account's group→chip assignment so the change takes effect WITHOUT waiting
 * for a worker membership event: a disabled/archived chip is dropped from candidates →
 * its groups are reassigned to another eligible member (multi-member) or cleared to NULL
 * (lone-member, so the coverage sweep then closes the orphaned jobs instead of hanging
 * them ⌛). The assignment is DERIVED state (the worker also recomputes it on its events);
 * this is a plain idempotent DB write the API process may do too. Best-effort: a failure
 * here NEVER fails the lifecycle op — the worker still self-heals on its next event.
 */
async function reassignAccount(
  accountId: string,
  client: PrismaClient,
): Promise<void> {
  try {
    await new Assigner({ db: client }).recalculate(accountId);
  } catch (e) {
    console.error("[chips.store] reassign after lifecycle change failed", e);
  }
}

export interface JitterInput {
  minMs: number;
  maxMs: number;
}

export interface CreateChipInput {
  label: string;
  dailyLimit?: number;
  jitter?: JitterInput;
  warmupOn?: boolean;
}

export interface UpdateChipInput {
  id: string;
  label?: string;
  dailyLimit?: number;
  jitter?: JitterInput;
  warmupOn?: boolean;
}

// ── READ ─────────────────────────────────────────────────────────────────────

/** All non-archived chips of the account, newest first. */
export function listChips(accountId: string, client: PrismaClient = prismaSingleton) {
  return withAccount(
    accountId,
    (tx) =>
      tx.chip.findMany({
        where: { accountId, state: { not: "archived" } },
        // ASC so newly added numbers land at the END of the list (before the add card).
        orderBy: { createdAt: "asc" },
      }),
    client,
  );
}

/** A single chip by id (null when missing — the API maps that to NOT_FOUND). */
export function getChip(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
) {
  return withAccount(
    accountId,
    (tx) => tx.chip.findUnique({ where: { id } }),
    client,
  );
}

// ── WRITE (record lifecycle) ──────────────────────────────────────────────────

/** Creates a chip SLOT (no socket yet — the QR comes later via connect). */
export function createChip(
  accountId: string,
  input: CreateChipInput,
  client: PrismaClient = prismaSingleton,
) {
  return withAccount(
    accountId,
    (tx) =>
      tx.chip.create({
        data: {
          accountId,
          label: input.label,
          ...(input.dailyLimit !== undefined && {
            dailyLimit: input.dailyLimit,
            effectiveLimitToday: seedEffectiveLimit(input.dailyLimit),
          }),
          ...(input.jitter && {
            jitterMinMs: input.jitter.minMs,
            jitterMaxMs: input.jitter.maxMs,
          }),
          ...(input.warmupOn !== undefined && {
            warmupOn: input.warmupOn,
            rampState: warmupRampState(input.warmupOn),
          }),
        },
      }),
    client,
  );
}

/** Edits a chip's config. Turning warmup OFF marks it warmed; turning it ON leaves the
 *  ramp state for the ramp scheduler (don't clobber in-progress warmup progress). */
export async function updateChip(
  accountId: string,
  input: UpdateChipInput,
  client: PrismaClient = prismaSingleton,
) {
  const updated = await withAccount(
    accountId,
    (tx) =>
      tx.chip.update({
        where: { id: input.id },
        data: {
          ...(input.label !== undefined && { label: input.label }),
          ...(input.dailyLimit !== undefined && { dailyLimit: input.dailyLimit }),
          ...(input.jitter && {
            jitterMinMs: input.jitter.minMs,
            jitterMaxMs: input.jitter.maxMs,
          }),
          ...(input.warmupOn !== undefined && {
            warmupOn: input.warmupOn,
            ...(input.warmupOn ? {} : { rampState: "warmed" as const }),
          }),
        },
      }),
    client,
  );
  void recordChipEvent(accountId, { chipId: input.id, type: "config_change", detail: "Configuração alterada" }, client);
  return updated;
}

/** Re-enables a disabled chip (then reassigns — it's an eligible candidate again). */
export async function enableChip(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
) {
  const chip = await withAccount(
    accountId,
    (tx) =>
      tx.chip.update({
        where: { id },
        data: { state: "active", disabledAt: null },
      }),
    client,
  );
  void recordChipEvent(accountId, { chipId: id, type: "enabled", detail: "Número reativado" }, client);
  await reassignAccount(accountId, client);
  return chip;
}

/** Disables a chip (receives no sends) + reassigns its groups (reassignAccount), so a
 *  group whose SOLE primary was this chip clears its coverage instead of hanging jobs. */
export async function disableChip(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
) {
  const chip = await withAccount(
    accountId,
    (tx) =>
      tx.chip.update({
        where: { id },
        data: { state: "disabled", disabledAt: new Date() },
      }),
    client,
  );
  void recordChipEvent(accountId, { chipId: id, type: "disabled", detail: "Número desabilitado" }, client);
  // Drop this chip from the assignment so its groups reassign (or clear → the coverage
  // sweep closes orphaned jobs) instead of hanging on a stale primary.
  await reassignAccount(accountId, client);
  return chip;
}

/** Archives a chip = discards its encrypted credential (chip_auth) + retires the slot,
 *  then reassigns its groups (same coverage rationale as disable). */
export async function archiveChip(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
) {
  const chip = await withAccount(
    accountId,
    async (tx) => {
      await tx.chipAuth.deleteMany({ where: { chipId: id } });
      return tx.chip.update({
        where: { id },
        data: { state: "archived", archivedAt: new Date(), sessionState: "logged_out" },
      });
    },
    client,
  );
  await reassignAccount(accountId, client);
  return chip;
}

/**
 * HARD-deletes a chip (the user chose to remove it; records are NOT preserved — by
 * design, to keep it simple). Clears the dangling assigner references
 * (group_assignment primary/pinned, group primary) and the RESTRICT-FK dispatch rows,
 * then deletes the chip — which cascades chip_auth, chip_group, daily_balance,
 * chip_event and the durable outbox. Re-balances the account so the groups it covered
 * get reassigned. A live worker session for this chip cleans up on its next lease miss.
 */
export async function deleteChip(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    async (tx) => {
      // Dangling references (scalar fields / optional FK) → clear so nothing points
      // at the removed chip.
      await tx.groupAssignment.updateMany({
        where: { primaryChipId: id },
        data: { primaryChipId: null },
      });
      await tx.groupAssignment.updateMany({
        where: { pinnedChipId: id },
        data: { pinnedChipId: null },
      });
      await clearGroupPrimaryChipForChip(tx, id);
      // Dispatch FK is RESTRICT (chip_id required, no cascade) → must go first.
      await tx.dispatch.deleteMany({ where: { chipId: id } });
      // chip_auth / chip_group / daily_balance / chip_event / durable outbox CASCADE.
      await tx.chip.delete({ where: { id } });
    },
    client,
  );
  await reassignAccount(accountId, client);
}

// ── WRITE (connection DB seams — the persisted half of connect/logout) ────────

export interface MarkConnectingResult {
  started: boolean;
  alreadyConnected: boolean;
  chipId: string;
}

/** The DB half of `connect`: idempotently marks a disconnected chip qr_pending so the
 *  supervisor pairs it. Does NOT touch an already-open session (clobbering qr_pending
 *  over a live socket just desyncs the DB — the socket doesn't restart). */
export function markConnecting(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
): Promise<MarkConnectingResult> {
  return withAccount(
    accountId,
    async (tx) => {
      const current = await tx.chip.findUniqueOrThrow({
        where: { id },
        select: { sessionState: true },
      });
      if (current.sessionState === "open") {
        return { started: false, alreadyConnected: true, chipId: id };
      }
      await tx.chip.update({
        where: { id },
        data: { sessionState: "qr_pending" },
      });
      return { started: true, alreadyConnected: false, chipId: id };
    },
    client,
  );
}

/** The DB half of `logout`: discards the encrypted credential + marks logged_out. */
export async function discardSessionCred(
  accountId: string,
  id: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    async (tx) => {
      await tx.chipAuth.deleteMany({ where: { chipId: id } });
      await tx.chip.update({
        where: { id },
        data: { sessionState: "logged_out", phone: null },
      });
    },
    client,
  );
  // Log the operator-initiated disconnect (the socket-side logout is logged by the
  // worker's session callback; this covers the "Desconectar" button path).
  void recordChipEvent(accountId, {
    chipId: id,
    type: "session_logged_out",
    detail: "Desconectado pelo painel",
  }, client);
}

// ── WRITE (dispatch-RUNTIME seams) ────────────────────────────────────────────
// The engine (session machine + warmup scheduler + admin probe) persists its state
// THROUGH the owner instead of writing chip / chip_auth / chip_group raw. The reads
// the engine does to drive sockets stay in the engine (see the header).

/** Persists a session transition (the worker's ChipSession state machine). phone is
 *  stamped only when provided (the open event carries it). */
export async function persistSessionState(
  accountId: string,
  chipId: string,
  sessionState: SessionState,
  phone: string | undefined,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    (tx) =>
      tx.chip.update({
        where: { id: chipId },
        data: { sessionState, ...(phone ? { phone } : {}) },
      }),
    client,
  );
}

export interface WarmupAdvance {
  changed: boolean;
  newLimit: number;
  warmed: boolean;
  days: number;
}

/** Advances one chip's warmup ramp: recomputes effectiveLimitToday from the PURE
 *  curve (warmupCurve over daysElapsed) and persists it. Idempotent — returns
 *  changed=false (no write) when the limit didn't move. Owns the warmup chip write +
 *  the ramp transition decision; the caller (scheduler) reflects the new limit into
 *  the day balance + cadence. */
export async function advanceWarmupRamp(
  accountId: string,
  chip: {
    id: string;
    dailyLimit: number;
    effectiveLimitToday: number;
    rampState: string;
    rampStart: Date | null;
  },
  now: Date,
  tz: string,
  client: PrismaClient = prismaSingleton,
): Promise<WarmupAdvance> {
  if (!chip.rampStart) {
    return {
      changed: false,
      newLimit: chip.effectiveLimitToday,
      warmed: chip.rampState === "warmed",
      days: 0,
    };
  }
  const days = daysElapsed(chip.rampStart, now, tz);
  const warmed = days >= RAMP_DAYS;
  const newLimit = warmed ? chip.dailyLimit : warmupCurve(days, chip.dailyLimit);
  // Only persist/recompute when the effective limit changes (idempotent).
  if (newLimit === chip.effectiveLimitToday && (!warmed || chip.rampState === "warmed")) {
    return { changed: false, newLimit, warmed, days };
  }
  await withAccount(
    accountId,
    (tx) =>
      tx.chip.update({
        where: { id: chip.id },
        data: { effectiveLimitToday: newLimit, rampState: warmed ? "warmed" : "warming" },
      }),
    client,
  );
  return { changed: true, newLimit, warmed, days };
}

// chip_auth — the encrypted Baileys credential. The CRYPTO stays at the worker edge
// (it holds the KMS keys); the store owns the DB row + the base64 ↔ Bytes bridge
// (a DB-edge concern). The blob carries its binary fields as base64. chipId-keyed.

export interface ChipAuthBlob {
  keyId: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

/** Reads the encrypted credential (base64 blob; the worker edge decrypts it). null =
 *  not paired. */
export async function readChipAuthRow(
  chipId: string,
  client: PrismaClient = prismaSingleton,
): Promise<ChipAuthBlob | null> {
  const row = await client.chipAuth.findUnique({
    where: { chipId },
    select: { keyId: true, iv: true, tag: true, encryptedBlob: true },
  });
  if (!row) return null;
  return {
    keyId: row.keyId,
    iv: Buffer.from(row.iv).toString("base64"),
    authTag: Buffer.from(row.tag).toString("base64"),
    ciphertext: Buffer.from(row.encryptedBlob).toString("base64"),
  };
}

/** Upserts the encrypted credential (base64 blob; the worker edge encrypted it). */
export function writeChipAuthRow(
  chipId: string,
  blob: ChipAuthBlob,
  client: PrismaClient = prismaSingleton,
): Promise<unknown> {
  const cols = {
    keyId: blob.keyId,
    iv: Buffer.from(blob.iv, "base64"),
    tag: Buffer.from(blob.authTag, "base64"),
    encryptedBlob: Buffer.from(blob.ciphertext, "base64"),
  };
  return client.chipAuth.upsert({
    where: { chipId },
    update: cols,
    create: { chipId, ...cols },
  });
}

/** Discards the encrypted credential (the socket-side logout cred wipe). */
export function discardChipAuth(
  chipId: string,
  client: PrismaClient = prismaSingleton,
): Promise<unknown> {
  return client.chipAuth.deleteMany({ where: { chipId } });
}

/** Persists an admin-probe result onto a chip↔group relation (the chips half of the
 *  junction's curation attributes). */
export function setChipGroupAdmin(
  accountId: string,
  chipId: string,
  groupId: string,
  isAdmin: boolean,
  client: PrismaClient = prismaSingleton,
): Promise<unknown> {
  return withAccount(
    accountId,
    (tx) =>
      tx.chipGroup.update({
        where: { chipId_groupId: { chipId, groupId } },
        data: { isAdmin },
      }),
    client,
  );
}

// ── CURATION (chip×group eligibility — the canSend set) ──────────────────────

export interface ChipGroupRow {
  groupId: string;
  jid: string;
  subject: string | null;
  canSend: boolean;
  isAdmin: boolean;
  participates: boolean;
}

export interface CurateItem {
  groupId: string;
  canSend: boolean;
}

/** This chip's group relations (curation view): eligibility + admin + membership. */
export async function listChipGroups(
  accountId: string,
  chipId: string,
  client: PrismaClient = prismaSingleton,
): Promise<ChipGroupRow[]> {
  const rows = await withAccount(
    accountId,
    (tx) =>
      tx.chipGroup.findMany({
        where: { accountId, chipId },
        include: { group: { select: { jid: true, subject: true } } },
        orderBy: { createdAt: "desc" },
      }),
    client,
  );
  return rows.map((r) => ({
    groupId: r.groupId,
    jid: r.group.jid,
    subject: r.group.subject,
    canSend: r.canSend,
    isAdmin: r.isAdmin,
    participates: r.participates,
  }));
}

/**
 * Applies the canSend eligibility item-by-item over the chip's EXISTING relations
 * (relations are born from discovery — curation never creates them, only flips canSend).
 * Curation = eligibility, NOT assignment (assignment is runtime read-only).
 */
export function setChipGroupEligibility(
  accountId: string,
  chipId: string,
  items: CurateItem[],
  client: PrismaClient = prismaSingleton,
): Promise<{ items: Array<{ groupId: string; canSend: boolean }> }> {
  return withAccount(
    accountId,
    async (tx) => {
      for (const item of items) {
        await tx.chipGroup.updateMany({
          where: { accountId, chipId, groupId: item.groupId },
          data: { canSend: item.canSend },
        });
      }
      const updated = await tx.chipGroup.findMany({
        where: { accountId, chipId },
        select: { groupId: true, canSend: true },
      });
      return { items: updated };
    },
    client,
  );
}

// ── READ (coverage view — group → primary + the failover pool + live status) ─

export type CoverageStatus = "covered" | "at-risk" | "no-network";

export interface GroupCoverageRow {
  groupId: string;
  groupName: string | null;
  primaryChipId: string | null;
  primaryChipLabel: string | null;
  /** Set when the primary is a manual HARD pin (vs auto least-loaded). */
  pinnedChipId: string | null;
  /** covered = primary live; at-risk = primary down but a member is live (pool covers);
   *  no-network = no live member at all. */
  status: CoverageStatus;
  /** All member chips that can serve the group (the failover pool). `connected` = the
   *  chip's session is open right now (eligible to be set primary). */
  members: Array<{ id: string; label: string; connected: boolean }>;
}

const isLive = (c: { state: string; sessionState: string } | null): boolean =>
  !!c && c.state === "active" && c.sessionState === "open";

/**
 * The per-group COVERAGE view (the Cobertura screen's read): each dispatch-eligible
 * group with its PRIMARY chip, the member pool (any of whom covers when the primary is
 * down), and a live status derived from the chips' current session/state. Read-only;
 * the assignment itself is owned by the Assigner.
 */
export async function listGroupCoverage(
  accountId: string,
  client: PrismaClient = prismaSingleton,
): Promise<GroupCoverageRow[]> {
  const groups = await withAccount(
    accountId,
    (tx) =>
      tx.group.findMany({
        where: { accountId, ...GROUP_ELIGIBLE },
        select: {
          id: true,
          subject: true,
          primaryChipId: true,
          primaryChip: { select: { label: true, state: true, sessionState: true } },
          assignment: { select: { pinnedChipId: true } },
          chipGroups: {
            where: { participates: true, canSend: true, chip: { state: "active" } },
            select: {
              chip: { select: { id: true, label: true, state: true, sessionState: true } },
            },
          },
        },
        orderBy: { subject: "asc" },
      }),
    client,
  );

  return groups.map((g) => {
    const members = g.chipGroups.map((cg) => cg.chip);
    const primaryLive = isLive(g.primaryChip);
    const anyMemberLive = members.some((m) => isLive(m));
    const status: CoverageStatus = primaryLive
      ? "covered"
      : anyMemberLive
        ? "at-risk"
        : "no-network";
    return {
      groupId: g.id,
      groupName: g.subject,
      primaryChipId: g.primaryChipId,
      primaryChipLabel: g.primaryChip?.label ?? null,
      pinnedChipId: g.assignment?.pinnedChipId ?? null,
      status,
      members: members.map((m) => ({ id: m.id, label: m.label, connected: isLive(m) })),
    };
  });
}

/**
 * Sets (or clears, chipId=null) the manual HARD PIN of a group's primary chip, then
 * reassigns so it takes effect immediately. The Assigner FORCES the pinned chip as
 * primary whenever it is an eligible candidate (overriding load-balancing); the member
 * pool still covers if it drops. Upserts the group_assignment (the row may not exist yet).
 */
export async function setPrimaryPin(
  accountId: string,
  groupId: string,
  chipId: string | null,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withAccount(
    accountId,
    async (tx) => {
      // A pin only makes sense for a chip that is an ELIGIBLE member of the group —
      // else the assigner silently ignores it but the UI would show a phantom pin.
      if (chipId !== null) {
        const member = await tx.chipGroup.findFirst({
          where: {
            accountId,
            groupId,
            chipId,
            participates: true,
            canSend: true,
            chip: { state: "active" },
          },
          select: { chipId: true },
        });
        if (!member) {
          throw new Error(
            "O chip precisa ser um membro elegível do grupo para ser fixado como primário.",
          );
        }
      }
      await tx.groupAssignment.upsert({
        where: { groupId },
        update: { pinnedChipId: chipId },
        create: { groupId, pinnedChipId: chipId },
      });
    },
    client,
  );
  await reassignAccount(accountId, client);
}

// ── READ (operator health console) ───────────────────────────────────────────

export interface ChipHealth {
  perChip: Array<{
    id: string;
    label: string;
    balance: number;
    effectiveLimit: number;
    warmupState: string;
    sessionStatus: string;
    reconnections: number;
  }>;
  queue: { depth: number; headOfLineAgeSec: number | null };
  accountQuota: { used: number; cap: number | null };
}

/**
 * Per-chip health (balance/limit/warmup/session) + queue depth + account quota. The
 * daily_balance row is keyed by the day in the ACCOUNT's timezone (dayInTz) — matching
 * the writer (ensureDayBalance) — so accounts off UTC read the correct day near local
 * midnight. (headOfLineAge / reconnections are socket-runtime metrics, not available in
 * the stateless API: surfaced as null/0.)
 */
export function chipHealthRows(
  accountId: string,
  client: PrismaClient = prismaSingleton,
): Promise<ChipHealth> {
  return withAccount(
    accountId,
    async (tx) => {
      const account = await tx.account.findUnique({ where: { id: accountId } });
      const day = dayInTz(new Date(), account?.timezone ?? DEFAULT_TZ);

      const chips = await tx.chip.findMany({
        where: { accountId, state: { not: "archived" } },
        include: { dailyBalances: { where: { day }, take: 1 } },
      });
      const depth = await tx.job.count({
        where: { accountId, state: "pending" },
      });

      const perChip = chips.map((c) => {
        const balance = c.dailyBalances[0];
        const effectiveLimit = balance?.effectiveLimit ?? c.effectiveLimitToday;
        const consumed = balance?.consumed ?? 0;
        return {
          id: c.id,
          label: c.label,
          balance: Math.max(effectiveLimit - consumed, 0),
          effectiveLimit,
          warmupState: c.rampState,
          sessionStatus: c.sessionState,
          // WIRE-RUNTIME: reconnection counter (a socket runtime metric).
          reconnections: 0,
        };
      });

      return {
        perChip,
        queue: {
          depth,
          // WIRE-RUNTIME: head-of-line age (comes from the reaper/orchestration).
          headOfLineAgeSec: null,
        },
        accountQuota: {
          used: perChip.reduce((s, c) => s + (c.effectiveLimit - c.balance), 0),
          cap: account?.accountCap ?? null,
        },
      };
    },
    client,
  );
}
