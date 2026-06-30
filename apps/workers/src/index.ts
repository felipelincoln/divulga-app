// @divulga/workers — thin RUNNER wiring the CHIPS module to the real Transport + queue.
//
// Composition (DESIGN §0): per active chip one ChipRunner (1 socket, 1 session,
// 1 cadence); per account a Reaper (sole failover), a per-campaign Release loop, a
// Relay, a chips Supervisor, and a blast Feedback as singletons. Auth load/save delegates
// to @divulga/crypto via AuthStore. The LOGIC lives in @divulga/domain/chips;
// here only wiring/IO.
//
// RUNTIME WIRING (orquestracao-chips.md / integracao-zap.md / disparo-rapido.md):
//  - `startOrchestration` brings up the loops (relay → feedback → reaper → supervisor)
//    with ONE root AbortSignal and ONE injected `SsePublisher`; returns `{stop}`.
//  - `startChip` builds the REAL transport (Baileys) and wires the ChipSession
//    callbacks to the publisher. REAL-ONLY: no toggle, no fake pairing.
//  - ONE `Queue` instance is shared by ALL loops: `onTerminal` lives in-memory on
//    the instance, so the chip ack and the blast feedback must pull/listen on the
//    SAME `Queue` (otherwise the listener never fires).
//
// In PROD api and workers are separate processes and the publisher becomes a
// shared pub/sub adapter (// WIRE-PROD); here the default publisher is no-op.

import { prisma, withAccount, DEFAULT_ACCOUNT, Prisma } from "@divulga/db";
import { createQueue } from "@divulga/queue";
import {
  createTransport,
  createEchoGuard,
  prismaEchoStore,
  type LabeledTransport,
} from "@divulga/transport";
import {
  composeHero,
  createShopeeFromEnv,
  readSubidCampaignMap,
  parseImageRef,
  probeAccountKeys,
  transportFetch,
  type ComposedHero,
} from "@divulga/shopee";
import {
  decryptedAccountKeys,
  invalidateShopeeAccount,
  shopeeForAccount,
} from "./shopee-account.js";
import {
  clearRuntimeControls,
  publishRuntimeControls,
  controlsRuntimeForAccount,
} from "./controls-runtime.js";
import {
  decrypt,
  decryptChipAuth,
  encryptChipAuth,
  hashPseudonym,
  keyProviderFromEnv,
  type ChipAuthState,
  type EncryptedBlob,
  type KeyProvider,
} from "@divulga/crypto";
import { isInert, isGroupActive } from "@divulga/contracts";
import type {
  AuthStore,
  Jid,
  MessageId,
  ChipId as ChipIdContract,
  TerminalFeedback,
  GroupsEvent,
  InboundEvent,
  ReceiptsEvent,
  PairingCodeEvent,
  SendContent,
  Transport,
  GroupReaderTransport,
} from "@divulga/contracts";
// Ids in the flavor the queue/domain objects carry (matches without casts).
import type { AccountId, ChipId, Queue, GroupId, Unsubscribe } from "@divulga/queue";
import {
  Assigner,
  Cadence,
  ChipRunner,
  DispatchStore,
  Reaper,
  ChipSession,
  dayInTz,
  ensureDayBalance,
  remainingBalance,
  warmupCurve,
  daysElapsed,
  onInbound,
  cancelGroupJobs,
  dropChipParticipation,
  recordChipEvent,
  loadCampaignsByEntryGroup,
  createWrapperPort,
  revokeOnConfirm,
  countCampaignTerminal,
  countBlastTerminal,
  resolveTerminalReservation,
  persistReceipts,
  reconcileCommission,
  registerOffPlatformCommission,
  emit,
  resolve,
  Router,
  type CadenceConfig,
  type InboundMsg,
  type PipelineDeps,
  type FinalReaction,
  type RevertDeps,
  type NotificationsPort,
  type InviteTransportReader,
} from "@divulga/domain";

export const APP_NAME = "@divulga/workers";

// Account Shopee-keys edge (decrypts + builds the real client). Re-exported so the
// api (triggers) uses the SAME per-account resolution. (C7)
export {
  decryptedAccountKeys,
  shopeeForAccount,
  invalidateShopeeAccount,
  type DecryptedAccountKeys,
  type AccountKeyState,
} from "./shopee-account.js";

// Runtime bridge for the CONTROLS (revert): live handles (Queue + registry) that
// the api edge reaches in the all-in-one. (C11/C12)
export {
  publishRuntimeControls,
  clearRuntimeControls,
  controlsRuntimeForAccount,
  type RuntimeControls,
} from "./controls-runtime.js";

const LEASE_TTL_MS = 120_000; // claim visibility timeout (job lease)

// Reaction map (link-status) → wire emoji. ⌛ on arrival; ✅/⚠️/❌ on close.
const EMOJI: Record<"hourglass" | FinalReaction, string> = {
  hourglass: "⌛", // ⌛
  check: "✅", // ✅
  warn: "⚠️", // ⚠️
  x: "❌", // ❌
};

// ───────────────────────────────────────────────────────────────────────────
// SsePublisher — THIN contract that the runtime edge (apps/api/dev.ts) will wire
// to the SseBus + Topics. Defined HERE (not in @divulga/api) to keep the
// dependency one-way: dev.ts (api) imports @divulga/workers, never the reverse.
// In prod a shared pub/sub adapter implements the same interface.
// ───────────────────────────────────────────────────────────────────────────
export interface SsePublisher {
  /** A chip's session transition (/stream/chips/:id/session + /stream/chips). */
  session(
    chipId: string,
    event: "qr" | "pairing_code" | "open" | "logged_out" | "parked",
    data: unknown,
  ): void;
  /** Live balance debit (/stream/chips). */
  balance(chipId: string, remaining: number, day: string): void;
  /** Per-group terminal feedback for a quick blast (/stream/disparos/:id). */
  blastTerminal(
    blastId: string,
    groupId: string,
    status: "delivered" | "not_delivered",
  ): void;
}

/** NO-OP publisher (standalone worker in prod without local SSE; // WIRE-PROD). */
export const PUBLISHER_NOOP: SsePublisher = {
  session: () => {},
  balance: () => {},
  blastTerminal: () => {},
};

// ───────────────────────────────────────────────────────────────────────────
// NotificationsPort — account-bound edge adapter. The domain emitters (reaper
// coverage sweeper → grupo_descoberto; pipeline → chaves_shopee/
// resolucao_indisponivel) receive this MINIMAL port. Best-effort: NEVER
// propagates a throw (a notification is a side effect, off the critical path).
// ───────────────────────────────────────────────────────────────────────────
function createNotifPort(accountId: string): NotificationsPort {
  return {
    async emit(e) {
      try {
        await emit({ db: prisma }, accountId, e);
      } catch (err) {
        console.error(`[${APP_NAME}] notif.emit ${e.type}`, err);
      }
    },
    async resolve(e) {
      try {
        await resolve({ db: prisma }, accountId, e);
      } catch (err) {
        console.error(`[${APP_NAME}] notif.resolve ${e.type}`, err);
      }
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// AbortSignal-cancelable sleep (shared by the clock-driven loops).
// ───────────────────────────────────────────────────────────────────────────
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(onDone, ms);
    function onDone(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", onDone);
      resolve();
    }
    signal.addEventListener("abort", onDone, { once: true });
  });
}

// ───────────────────────────────────────────────────────────────────────────
// Prisma+crypto AuthStore — crypto/PG stay OUTSIDE the transport. DESIGN §8.
// ───────────────────────────────────────────────────────────────────────────
function createAuthStore(chipId: ChipId, keys: KeyProvider): AuthStore {
  // The EncryptedBlob carries binary fields as base64 (text); the columns
  // chip_auth.{encryptedBlob,iv,tag} are Bytes — base64 ↔ Buffer bridge at the edge.
  return {
    async loadAuth(): Promise<unknown | null> {
      const row = await prisma.chipAuth.findUnique({ where: { chipId } });
      if (!row) return null;
      return decryptChipAuth(
        {
          keyId: row.keyId,
          iv: Buffer.from(row.iv).toString("base64"),
          authTag: Buffer.from(row.tag).toString("base64"),
          ciphertext: Buffer.from(row.encryptedBlob).toString("base64"),
        },
        keys,
      );
    },
    async saveAuth(blob: unknown): Promise<void> {
      const enc = encryptChipAuth(blob as ChipAuthState, keys);
      const data = {
        encryptedBlob: Buffer.from(enc.ciphertext, "base64"),
        keyId: enc.keyId,
        iv: Buffer.from(enc.iv, "base64"),
        tag: Buffer.from(enc.authTag, "base64"),
      };
      await prisma.chipAuth.upsert({
        where: { chipId },
        update: data,
        create: { chipId, ...data },
      });
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Bootstrap of a ChipRunner wired to the real Transport.
// ───────────────────────────────────────────────────────────────────────────
export interface RunnerHandle {
  runner: ChipRunner;
  session: ChipSession;
  transport: LabeledTransport;
  /** Recomputes the live chip's cadence (A7: ramp step / daily reset). */
  reconfigureCadence: (cfg: CadenceConfig) => void;
  /**
   * "Refresh" button: re-fetch + reconcile + update the runner's LIVE state
   * (lanes + jidCache), not just the DB — otherwise a new/reaped group never
   * reaches routing until the next discovery. §refresh-membros (audit #5/#6).
   */
  resyncMembership: () => Promise<{ groups: number; reaped: number }>;
  /**
   * FAILOVER hook (cheap): replaces the runner's live `lanes` set in place —
   * called by the supervisor each poll tick with the current `assigner.chipLanes`
   * (which now reflects chip health from the DB `session_state`). When a primary
   * chip goes down, ANY eligible participant's lanes gain its groups within one
   * tick (they race to claim; SKIP LOCKED keeps it ≤1); when the primary recovers,
   * they drop again. Does NOT re-fetch WhatsApp membership (that's
   * `resyncMembership`) — just sets the array.
   */
  setLanes: (lanes: GroupId[]) => void;
  /**
   * Liveness of the consumption loop. The runner's run() promise is retained and
   * watched: false once it settles or rejects. The supervisor uses this to detect
   * a dead loop (chip row still active, session still open) and recreate the chip
   * — a state map-membership + session state alone cannot infer.
   */
  isAlive: () => boolean;
  stop: () => Promise<void>;
}

// ───────────────────────────────────────────────────────────────────────────
// ChipsRegistry — MINIMAL port the supervisor exposes so the schedulers
// (ramp/reset/reaction) can reach a LIVE chip: resolve its transport (revoke/
// react) and recompute its cadence (A7). Without it the schedulers would only
// touch the DB and the chip's runtime would lag until the next boot.
// ───────────────────────────────────────────────────────────────────────────
export interface ChipsRegistry {
  handle(chipId: string): RunnerHandle | undefined;
  transportOf(chipId: string): Transport | null;
  all(): Array<{ chipId: string; handle: RunnerHandle }>;
}

// PIPELINE deps for per-ACCOUNT ingestion: real Shopee ALREADY holding the
// account keys (C7 — memoized by accountId, short TTL), Prisma + notif. Without
// it ingestion would resolve with the central-only facade and the affiliate
// conversion would never generate a real link. Notif wires the account port
// (chaves_shopee/resolucao_indisponivel).
async function pipelineDepsOfAccount(accountId: string): Promise<PipelineDeps> {
  return {
    shopee: await shopeeForAccount(accountId),
    db: prisma,
    notif: createNotifPort(accountId),
    // CLICK-TRACKING: wraps the real product link in the redirect_wrapper → the
    // post's link becomes the short URL `/r/:slug` (unguessable short slug =
    // key; idempotent get-or-create per campaign×group, inside withAccount/RLS).
    wrapper: createWrapperPort({
      db: prisma,
      baseUrl: process.env.REDIRECT_BASE_URL!,
    }),
  };
}

/**
 * Resolves the card's HERO BEFORE the send and attaches it on `content.preview.hero`
 * (FULL image + 192px thumb + dimensions). The transport UPLOADS the full image
 * (waUploadToServer) and builds the WAUrlInfo's `highQualityThumbnail` →
 * WhatsApp's LARGE HERO. Composes from the safe image (`preview.image`, opaque
 * ref) via `composeHero` (anti-SSRF fetch + sharp). MEMOIZES by (url,mode,bg) —
 * the SAME product fanned out to N groups composes only ONCE. Failure (fetch/sharp)
 * → LOGS and proceeds WITHOUT hero (fallback: small preview/nothing; never blocks
 * the send).
 *
 * Wraps the transport's `send` at the edge (worker), keeping the
 * `BaileysTransport` object/type intact — the domain (ChipRunner) keeps calling
 * `send` unaware of the resolution.
 */
function wireThumbnailResolution(
  transport: { send: BaileysTransportSend },
  chipId: string,
): void {
  // Cache by (url,mode,bg) → Promise<ComposedHero|null>: dedups the fan-out of
  // the same product (N groups) and the deterministic resends.
  const memo = new Map<string, Promise<ComposedHero | null>>();
  const sendOriginal = transport.send.bind(transport);

  transport.send = async (jid: Jid, content: SendContent, messageId: MessageId) => {
    const ref = content.preview?.image;
    if (ref && !content.preview?.hero) {
      const { url, mode, bg } = parseImageRef(ref);
      const key = `${url}|${mode}|${bg}`;
      let p = memo.get(key);
      if (!p) {
        p = composeHero(url, mode, bg).catch((e) => {
          console.warn(`[${APP_NAME}] hero chip ${chipId} (${url})`, e);
          return null;
        });
        memo.set(key, p);
      }
      const hero = await p;
      if (hero) {
        // Attaches without mutating the persisted post: shallow spread of the preview.
        content = {
          ...content,
          preview: {
            ...content.preview,
            hero: {
              image: hero.image,
              thumb: hero.thumb,
              width: hero.width,
              height: hero.height,
            },
          },
        };
      }
    }
    return sendOriginal(jid, content, messageId);
  };
}

type BaileysTransportSend = (
  jid: Jid,
  content: SendContent,
  messageId: MessageId,
) => Promise<import("@divulga/contracts").SendAck>;

/**
 * Default active-window basis for the cadence floor (whole day). A separate phase
 * redesigns cadence; until then this is a constant (the account-wide active window
 * is no longer a config input).
 */
const DEFAULT_ACTIVE_WINDOW_HOURS = 24;

/**
 * A7 — builds a chip's `CadenceConfig` for an effective day limit. The SAME
 * effect that boot, ramp, and reset trigger (extracted so they don't diverge).
 */
function cadenceConfigOfChip(
  chip: { jitterMinMs?: number; jitterMaxMs?: number } | null,
  windowHours: number,
  effectiveDayLimit: number,
): CadenceConfig {
  return {
    activeWindowHours: windowHours,
    effectiveDayLimit,
    jitterMinMs: chip?.jitterMinMs ?? 1000,
    jitterMaxMs: chip?.jitterMaxMs ?? 5000,
  };
}

export interface StartChipOpts {
  accountId: string;
  chipId: ChipId;
  accountTz: string;
  keys: KeyProvider;
  signal: AbortSignal;
  /** The SAME Queue as the other loops (onTerminal in-memory per instance). */
  queue: Queue;
  /** Runtime edge (SSE). Defaults to no-op (standalone worker). */
  publisher?: SsePublisher;
  /**
   * Resolves the transport of ANY live chip (revoke-on-confirm needs the number
   * that dispatched, not necessarily this one). Optional — without it the revoke
   * becomes a "nao_acionavel" no-op. Wired by the supervisor with its registry.
   */
  transportByChip?: (chipId: string) => Transport | null;
}

// ── MEMBERSHIP — reconcile + reaper + delta (member refresh) ─────────────────
// PER-ACCOUNT salt (process cache) for hashPseudonym of member identities. Read
// once from Account.metricSalt. Without salt → member tracking degraded (skips).
const saltCache = new Map<string, string>();
async function saltOfAccount(accountId: string): Promise<string> {
  const cached = saltCache.get(accountId);
  if (cached) return cached;
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { metricSalt: true },
  });
  const salt = account?.metricSalt ?? "";
  if (salt) saltCache.set(accountId, salt);
  return salt;
}

// POOL dedup: the SAME group-participants.update reaches EVERY chip that
// participates in the group. Applies the delta once per event within a short
// window; without it membersCount would inflate by ×N(chips). Module-level on
// purpose (shared across ALL sessions in this process).
// Accepted limitation (audit #4): the key is by CONTENT (the Baileys payload
// carries no event-id), so add→leave→re-add of the SAME member by the SAME
// author within <60s collides and the 2nd +1 is lost (undercounts by 1).
// Self-corrects on reconcile/24h-pull.
const DEDUP_DELTA_MS = 60_000;
const dedupDelta = new Map<string, number>();
function deltaUnseen(key: string, now: number): boolean {
  const seen = dedupDelta.get(key);
  if (seen != null && now - seen < DEDUP_DELTA_MS) return false;
  dedupDelta.set(key, now);
  if (dedupDelta.size > 5_000) {
    for (const [k, t] of dedupDelta) {
      if (now - t > DEDUP_DELTA_MS) dedupDelta.delete(k);
    }
  }
  return true;
}

// PER-GROUP upsert + member set-diff for ONE snapshot group, inside a tx. The
// SHARED unit reused by reconcileMembershipDb (full snapshot + reaper) and
// reconcileOneGroup (single group, NO reaper). FREEZE: a DISABLED group is INERT
// — skip every WhatsApp-driven write and only mark it `present` (so the caller's
// reaper, when it has one, keeps it out of the absent set). Pushes onto `out`.
async function reconcileGroupTx(
  tx: Prisma.TransactionClient,
  accountId: string,
  chipId: string,
  g: GroupsEvent[number],
  salt: string | null,
  now: Date,
  present: Set<string>,
  out: Array<{ id: string; jid: string }>,
): Promise<void> {
  // FREEZE — a DISABLED group is INERT: skip every WhatsApp-driven write
  // (name/count/members) AND keep it OUT of the reaper's absent set (it's
  // `present`). Re-enable does a per-group resync (resyncGroupOnEnable).
  const existing = await tx.group.findUnique({
    where: { accountId_jid: { accountId, jid: g.jid } },
    select: { state: true },
  });
  if (existing && isInert(existing.state)) {
    present.add(g.jid);
    return;
  }
  const group = await tx.group.upsert({
    where: { accountId_jid: { accountId, jid: g.jid } },
    // UPDATE does NOT touch membership: preserves an already-set
    // full/ineligible (the left/discovered→active promotion is
    // conditional below). CREATE starts 'active'. (audit #1: don't
    // downgrade the discovered membership.)
    update: {
      subject: g.subject,
      ...(g.members != null && g.members > 0
        ? { membersCount: g.members, membersCountReadAt: now }
        : {}),
    },
    create: {
      accountId,
      jid: g.jid,
      subject: g.subject,
      membership: "active",
      ...(g.members != null && g.members > 0
        ? { membersCount: g.members, membersCountReadAt: now }
        : {}),
    },
  });
  // Re-joined the group (or just discovered) → promotes to 'active'; NEVER
  // downgrades full/ineligible.
  if (group.membership === "discovered" || group.membership === "left") {
    await tx.group.update({
      where: { id: group.id },
      data: { membership: "active" },
    });
  }
  await tx.chipGroup.upsert({
    where: { chipId_groupId: { chipId, groupId: group.id } },
    update: { participates: true },
    create: { chipId, groupId: group.id, accountId, participates: true },
  });
  present.add(g.jid);
  out.push({ id: group.id, jid: g.jid });

  // ── MEMBER DIFF (join/left by set difference) ──
  // Only with a REAL participant list (a fetch without a list does NOT
  // zero the set). current = snapshot hashes; existing = groupMember.
  // Cold-start (existing empty) = baseline: seeds WITHOUT generating joins.
  const list = g.participants;
  if (salt && Array.isArray(list) && list.length > 0) {
    const current = new Set(list.map((p) => hashPseudonym(salt, p)));
    const rows = await tx.groupMember.findMany({
      where: { groupId: group.id },
      select: { userHash: true },
    });
    const existingMembers = new Set(rows.map((r) => r.userHash));
    const coldStart = existingMembers.size === 0;
    const joined = [...current].filter((h) => !existingMembers.has(h));
    const left = [...existingMembers].filter((h) => !current.has(h));
    if (!coldStart && joined.length > 0) {
      await tx.memberEvent.createMany({
        data: joined.map((h) => ({
          accountId, groupId: group.id, userHash: h, action: "joined" as const, ts: now,
        })),
      });
    }
    if (!coldStart && left.length > 0) {
      await tx.memberEvent.createMany({
        data: left.map((h) => ({
          accountId, groupId: group.id, userHash: h, action: "left" as const, ts: now,
        })),
      });
    }
    if (joined.length > 0) {
      await tx.groupMember.createMany({
        data: joined.map((h) => ({ accountId, groupId: group.id, userHash: h })),
        skipDuplicates: true,
      });
    }
    if (left.length > 0) {
      await tx.groupMember.deleteMany({
        where: { groupId: group.id, userHash: { in: left } },
      });
    }
    // membersCount = COUNT(groupMember) — SINGLE source (the real UNION
    // across chips, not a single chip's view via current.size). Same source
    // as the push → the two writers converge (audit #1/#2).
    const total = await tx.groupMember.count({ where: { groupId: group.id } });
    await tx.group.update({
      where: { id: group.id },
      data: { membersCount: total, membersCountReadAt: now },
    });
  }
}

// SET-DIFFERENCE reconciliation from a COMPLETE snapshot
// (groupFetchAllParticipating): upserts the present ones (membership=active,
// absolute count + freshness stamp) AND reaps the absent ones (this chip left →
// participates=false; with NO chip covering → membership=left). The reaper only
// runs on a NON-EMPTY snapshot — an empty/transient fetch never zeroes coverage.
async function reconcileMembershipDb(
  accountId: string,
  chipId: string,
  groups: GroupsEvent,
): Promise<{ groups: Array<{ id: string; jid: string }>; reaped: number }> {
  const salt = await saltOfAccount(accountId);
  return withAccount(
    accountId,
    async (tx) => {
      const present = new Set<string>();
      const out: Array<{ id: string; jid: string }> = [];
      const now = new Date();
      for (const g of groups) {
        await reconcileGroupTx(tx, accountId, chipId, g, salt, now, present, out);
      }
      let reaped = 0;
      if (present.size > 0) {
        const absent = await tx.chipGroup.findMany({
          where: {
            chipId,
            participates: true,
            group: { accountId, jid: { notIn: [...present] } },
          },
          select: { groupId: true },
        });
        for (const cg of absent) {
          const { leftUncovered } = await dropChipParticipation(
            tx,
            accountId,
            chipId,
            cg.groupId,
          );
          if (leftUncovered) {
            // a group no chip covers any more is no longer an eligible target —
            // cancel its pending jobs in-tx so they never linger. The claim-gate
            // already blocks them; this also stops PASSO 1's round-completion guard
            // from stalling on a job that can never be claimed.
            await cancelGroupJobs(tx, accountId, cg.groupId, "reaper left");
          }
          reaped += 1;
        }
      }
      return { groups: out, reaped };
    },
    prisma,
    { timeout: 60_000, maxWait: 5_000 }, // a large reconcile must not blow past 5s
  );
}

// PER-GROUP reconcile from a SINGLE-group snapshot — ONLY the upsert + member
// set-diff (reconcileGroupTx), NO reaper. CRITICAL (audit M3): reusing
// reconcileMembershipDb for one group would mass-reap the chip's OTHER groups
// (its full snapshot is absent here). Used by resyncGroupOnEnable.
async function reconcileOneGroup(
  accountId: string,
  chipId: string,
  groups: GroupsEvent,
): Promise<{ groups: Array<{ id: string; jid: string }> }> {
  const salt = await saltOfAccount(accountId);
  return withAccount(
    accountId,
    async (tx) => {
      const present = new Set<string>();
      const out: Array<{ id: string; jid: string }> = [];
      const now = new Date();
      for (const g of groups) {
        await reconcileGroupTx(tx, accountId, chipId, g, salt, now, present, out);
      }
      return { groups: out };
    },
    prisma,
    { timeout: 60_000, maxWait: 5_000 },
  );
}

// RE-ENABLE resync: a best-effort PER-GROUP refresh of name/count/members when a
// group is re-enabled. Picks a CONNECTED member chip (mirror fetchGroupPhotoUrl),
// reads ONE group's live snapshot and reconciles it WITHOUT the reaper. No member
// chip / split deploy → no-op (the frozen name/count from the DB stay).
export async function resyncGroupOnEnable(
  accountId: string,
  groupId: string,
): Promise<void> {
  const rt = controlsRuntimeForAccount(accountId);
  if (!rt) return; // split deploy / orchestration not here
  const group = await withAccount(
    accountId,
    (tx) =>
      tx.group.findUnique({
        where: { id: groupId },
        select: { jid: true, state: true },
      }),
    prisma,
  );
  if (!group || !isGroupActive(group.state)) return; // disabled again / gone
  const connected = rt.connectedChips();
  if (connected.length === 0) return; // nothing live to ask
  // A live CONNECTED chip that is a MEMBER of this group (same predicate as the
  // group-photo lazy read).
  const members = await withAccount(
    accountId,
    (tx) =>
      tx.chipGroup.findMany({
        where: { accountId, groupId, participates: true, chipId: { in: connected } },
        select: { chipId: true },
      }),
    prisma,
  );
  const chipId = members[0]?.chipId;
  if (!chipId) return; // no connected member chip → frozen name/count stay
  const transport = rt.transportByChip(chipId);
  if (!transport || !isGroupReader(transport)) return;
  const snapshot = await transport.readOneGroup(group.jid as Jid);
  await reconcileOneGroup(accountId, chipId, [snapshot]);
}

// "Refresh" button (and picks up new groups): COMPLETE re-fetch per live chip +
// reconcile (with reaper). Awaitable, returns a summary, recomputes the
// assignment at the end so the router reflects new/reaped groups. No-op if the
// orchestration does not run in THIS process (split deploy).
export async function resyncAccountGroups(
  accountId: string,
): Promise<{ chips: number; groups: number; reaped: number }> {
  const rt = controlsRuntimeForAccount(accountId);
  if (!rt) return { chips: 0, groups: 0, reaped: 0 };
  let chips = 0;
  let groups = 0;
  let reaped = 0;
  // Delegates to each chip's LIVE runner: it fetches + reconciles + updates its
  // own state (lanes + jidCache), not just the DB (audit #5/#6). A chip without a
  // live socket / a failing fetch → resyncChip rejects/null → skips (does NOT
  // reap by mistake). `groups` sums per chip (cosmetic in the toast).
  for (const chipId of rt.allChips()) {
    const r = await rt.resyncChip(chipId).catch(() => null);
    if (!r) continue;
    chips += 1;
    groups += r.groups;
    reaped += r.reaped;
  }
  return { chips, groups, reaped };
}

// LAZY group photo: on-demand preview URL for a group, fetched through a LIVE
// connected chip's Baileys socket. NEVER persisted (the web react-query-caches
// it). Returns null when the orchestration isn't in THIS process (split deploy)
// or no chip is connected — and best-effort null on no picture / privacy.
export async function fetchGroupPhotoUrl(
  accountId: string,
  groupId: string,
  groupJid: string,
): Promise<string | null> {
  const rt = controlsRuntimeForAccount(accountId);
  if (!rt) return null; // split deploy / orchestration not here
  // A disabled group is INERT — never reach the live socket for it (the web
  // shows initials, frozen name/count from the DB).
  const grp = await withAccount(
    accountId,
    (tx) => tx.group.findUnique({ where: { id: groupId }, select: { state: true } }),
    prisma,
  );
  if (!grp || !isGroupActive(grp.state)) return null;
  const connected = rt.connectedChips();
  if (connected.length === 0) return null; // nothing live to ask
  // The photo can only be read by a chip that is actually a MEMBER of the group —
  // a connected NON-member just fails. So pick a CONNECTED chip that participates
  // in THIS group; null when none (→ the web shows initials until a member chip
  // reconnects).
  const members = await withAccount(
    accountId,
    (tx) =>
      tx.chipGroup.findMany({
        where: {
          accountId,
          groupId,
          participates: true,
          chipId: { in: connected },
        },
        select: { chipId: true },
      }),
    prisma,
  );
  const chipId = members[0]?.chipId;
  if (!chipId) return null; // no connected chip is a member of this group
  const transport = rt.transportByChip(chipId);
  if (!transport) return null;
  return transport.profilePictureUrl(groupJid).catch(() => null);
}

// LAZY chip photo: the connected number's OWN WhatsApp profile picture, fetched via
// its own live socket. NEVER persisted (the web react-query-caches it). null when the
// orchestration isn't in THIS process, the chip isn't connected, or it has no
// picture / privacy.
export async function fetchChipPhotoUrl(
  accountId: string,
  chipId: string,
): Promise<string | null> {
  const rt = controlsRuntimeForAccount(accountId);
  if (!rt) return null; // split deploy / orchestration not here
  const transport = rt.transportByChip?.(chipId);
  if (!transport) return null; // not connected in this process
  const chip = await withAccount(
    accountId,
    (tx) => tx.chip.findUnique({ where: { id: chipId }, select: { phone: true } }),
    prisma,
  );
  if (!chip?.phone) return null; // not paired yet → no own jid
  const ownJid = `${chip.phone}@s.whatsapp.net`;
  return transport.profilePictureUrl(ownJid).catch(() => null);
}

/**
 * ELIGIBLE CAMPAIGNS for a chip's current lanes — the active campaigns whose
 * target groups intersect `lanes`, each with the account tz (the GCRA gate
 * evaluates the window in it). Ordered by the oldest pending campaign job across
 * the chip's groups (anti-starvation: recovers global FIFO fairness between
 * campaigns). One cheap query per tick; empty lanes → []. The `eligibleCampaigns`
 * runner dep is the single source of truth for group→campaign at claim time.
 */
async function eligibleCampaignsForLanes(
  accountId: string,
  accountTz: string,
  lanes: string[],
): Promise<Array<{ campaignId: string; tz: string }>> {
  if (lanes.length === 0) return [];
  const rows = await withAccount(
    accountId,
    (tx) => tx.$queryRaw<Array<{ campaign_id: string }>>`
      SELECT j.batch_id AS campaign_id
      FROM job j
      JOIN campaign c ON c.id = j.batch_id AND c.status = 'active'
      WHERE j.account_id = ${accountId}
        AND j.source = 'campaign'
        AND j.state = 'pending'
        AND j.group_id = ANY(${lanes}::text[])
      GROUP BY j.batch_id
      ORDER BY MIN(j.deposited_at), MIN(j.seq)
    `,
    prisma,
  );
  return rows.map((r) => ({ campaignId: r.campaign_id, tz: accountTz }));
}

export async function startChip(opts: StartChipOpts): Promise<RunnerHandle> {
  const { accountId, chipId, accountTz, keys, signal, queue } = opts;
  const pub = opts.publisher ?? PUBLISHER_NOOP;
  const dispatchStore = new DispatchStore({ db: prisma });
  const assigner = new Assigner({ db: prisma });
  // C2 — DURABLE echo-guard (chip_outbound_durable): survives restart, so this
  // chip's fromMe msg never re-becomes ingestion. `mark` is idempotent by
  // PK [chip_id,message_id]; the deterministic resend stays a no-op.
  const echoGuard = createEchoGuard(prismaEchoStore({ db: prisma, accountId }));

  // PER-CHIP AbortController, chained to the root signal: taking the chip down
  // (disable/archive/logout) aborts this runner's loop WITHOUT bringing the
  // others down. The root signal still aborts all of them (global shutdown).
  const acChip = new AbortController();
  if (signal.aborted) acChip.abort();
  else signal.addEventListener("abort", () => acChip.abort(), { once: true });
  const chipSignal = acChip.signal;

  // Mutable state of the groups this chip covers (membership × assignment).
  let lanes: GroupId[] = [];

  // leaseGuard = "may I hold the socket?". Single-owner of the socket is no longer
  // lease-coupled: INVARIANT A (≤1 in-flight per group) is enforced in-claim, and
  // the per-job lease + Reaper own failover. So the socket may always open; the
  // transport signature still takes a leaseGuard thunk (preserved).
  const leaseGuard = async (): Promise<boolean> => true;

  // PAIRING CODE: the chip's phone (when known) enables the code-pairing path
  // alongside the QR. Digits only (E.164, no `+`/spaces) — Baileys' requirement.
  // Absent/unknown phone → undefined → only the QR is offered. Read once at boot.
  const knownPhone = (await prisma.chip.findUnique({
    where: { id: chipId },
    select: { phone: true },
  }))?.phone;
  const pairingPhone = knownPhone
    ? knownPhone.replace(/\D/g, "") || undefined
    : undefined;

  // REAL-ONLY: the transport is ALWAYS the real Baileys (no toggle, no fake).
  const transport = createTransport({
    authStore: createAuthStore(chipId, keys),
    config: { jitter_min_ms: 1000, jitter_max_ms: 5000, pairingPhone },
    leaseGuard,
    // brand bridge: the transport uses the manual ChipId from contracts; the
    // domain/queue use the Zod flavor. Same string at runtime.
    chip_id: chipId as never,
    echoGuard,
  });

  // RUNTIME (image): resolves the card's thumb BEFORE the send and attaches it on
  // content.preview.hero (memoized by url/mode/bg for the same product's fan-out).
  // The transport stays dumb (just relays the ready Buffer).
  wireThumbnailResolution(transport, chipId);

  // PAIRING CODE — alternative to the QR (does NOT change session state, so it's
  // wired HERE directly on the transport, alongside publishQr's source). Fires only
  // when the phone is known and the socket is fresh; publishes to the SAME session
  // channel so the front shows both QR and code. (mirrors the QR wiring)
  const unsubPairingCode = transport.onPairingCode((e: PairingCodeEvent) =>
    pub.session(chipId, "pairing_code", { code: e.code }),
  );

  // RECEIPTS (§3) — onReceipts is per-chip (labeled transport). A receipt does NOT
  // change session state, so it's wired HERE directly on the transport (outside
  // ChipSession). persistReceipts does an idempotent upsert per participant; the
  // callback is best-effort (try/catch) so a receipt never brings the runner down.
  const unsubReceipts = transport.onReceipts((receipts: ReceiptsEvent) => {
    // Salt read per-event (cached when non-empty) — NOT frozen at boot, so it
    // doesn't get stuck on "" if the salt is provisioned later (audit #9). Without
    // salt → does not persist (won't pseudonymize with a public key), like membership.
    void (async () => {
      const salt = await saltOfAccount(accountId);
      if (!salt) return;
      await persistReceipts(
        { db: prisma, hashUser: (lid) => hashPseudonym(salt, lid) },
        accountId,
        receipts,
      );
    })().catch((e) => console.error(`[${APP_NAME}] receipts chip ${chipId}`, e));
  });

  // C1 — INGESTION (§5). Mirrors the receipts pattern: subscribes to the
  // transport's raw `onInbound` hook and delegates to the ready `onInbound`
  // LOGIC (domain). The durable echo-guard becomes `isEcho`; the ⌛/✅/⚠️/❌
  // react goes out through THIS chip's transport (socket owner in the entry
  // group). The target campaign is resolved by the entry group
  // (loadCampaignByEntryGroup). Best-effort: an inbound never brings the runner down.
  const unsubInbound = transport.onInbound((e: InboundEvent) => {
    const msg: InboundMsg = {
      accountId: accountId as AccountId,
      entryGroupJid: e.group_jid as string,
      messageId: e.message_id as string,
      key: e.key,
      text: e.text,
      chipId,
    };
    // Resolves the per-account deps AT the moment of the inbound: shopee loads the
    // ACCOUNT's keys (memoized, short TTL) → affiliate conversion generates a real link. (C7)
    void pipelineDepsOfAccount(accountId)
      .then((pipelineDeps) =>
        onInbound(
          {
            ...pipelineDeps,
            loadCampaignsByEntryGroup: (accountId, jid) =>
              loadCampaignsByEntryGroup(prisma, accountId, jid),
            entryGroupActive: (accountId, jid) =>
              withAccount(
                accountId,
                (tx) =>
                  tx.group.findUnique({
                    where: { accountId_jid: { accountId, jid } },
                    select: { state: true },
                  }),
                prisma,
                // A group we don't know yet (g == null) is NOT disabled — let the
                // inbound through (it may belong to a campaign / trigger discovery),
                // matching campaigns.assertEntryGroupActive. Only a KNOWN disabled
                // group blocks ingestion.
              ).then((g) => !g || isGroupActive(g.state)),
            isEcho: (chipId, mid) => echoGuard.isOurs(chipId as ChipIdContract, mid as MessageId),
            applyReact: async (m, reaction) => {
              await transport.react(
                m.entryGroupJid as Jid,
                m.messageId as MessageId,
                EMOJI[reaction],
                m.key, // full raw key (exact fromMe+participant for the web)
              );
            },
          },
          msg,
        ),
      )
      .catch((err) => console.error(`[${APP_NAME}] inbound chip ${chipId}`, err));
  });

  const cadence = new Cadence();

  // phone captured in onGroups/onOpen to report to the publisher.
  const session = new ChipSession({
    transport,
    persistState: async (state, phone) => {
      await withAccount(
        accountId,
        (tx) =>
          tx.chip.update({
            where: { id: chipId },
            data: { sessionState: state, ...(phone ? { phone } : {}) },
          }),
        prisma,
      );
    },
    reconcileMembership: async (groups) => {
      // SET-DIFFERENCE reconciliation (upsert present + reap absent + freshness
      // stamp), the SAME one reused by the "Refresh" button. §refresh-membros.
      const { groups: upserted } = await reconcileMembershipDb(
        accountId,
        chipId,
        groups,
      );
      // brand bridge: jid is Zod-branded; the cache/`send` use the manual brand
      // from contracts — same string at runtime.
      for (const g of upserted) jidCache.set(g.id, g.jid as unknown as Jid);
      await assigner.recalculate(accountId);
      lanes = await assigner.chipLanes(accountId, chipId);
    },
    upsertGroups: async (groups) => {
      // REAL-TIME chip-joined-a-group (groups.upsert). PER-GROUP reconcile WITHOUT
      // the reaper (reconcileOneGroup loops over the partial set): a full reconcile
      // here would mass-reap the chip's OTHER groups (absent from this push).
      if (groups.length === 0) return;
      const { groups: upserted } = await reconcileOneGroup(
        accountId,
        chipId,
        groups,
      );
      for (const g of upserted) jidCache.set(g.id, g.jid as unknown as Jid);
      await assigner.recalculate(accountId);
      lanes = await assigner.chipLanes(accountId, chipId);
    },
    leaveGroup: async ({ jid }) => {
      // REAL-TIME chip-removed-from-a-group (best-effort). Drops this chip's
      // participation; if no other chip still covers the group, the group's
      // membership becomes "left". DISABLED groups are frozen/inert → ignored.
      await withAccount(
        accountId,
        async (tx) => {
          const group = await tx.group.findUnique({
            where: { accountId_jid: { accountId, jid } },
            select: { id: true, state: true },
          });
          if (!group || !isGroupActive(group.state)) return;
          const dropped = await dropChipParticipation(tx, accountId, chipId, group.id);
          // The chip left → cancel this group's pending+unlocked jobs in the SAME
          // tx, so no stale link fires if it later rejoins. Complements the queue
          // gate's eligibility guard (membership='left' is now ineligible there).
          // UNCONDITIONAL by this hook's own policy (not gated on leftUncovered).
          await cancelGroupJobs(tx, accountId, group.id, "group left");
          if (dropped.changed)
            void recordChipEvent(accountId, { chipId, type: "group_left", detail: "Saiu do grupo", groupId: group.id });
        },
        prisma,
      );
      await assigner.recalculate(accountId);
      lanes = await assigner.chipLanes(accountId, chipId);
    },
    applyMembersDelta: async (e) => {
      // EVENT-DRIVEN: join/leave push → writes memberEvent (log) + updates the
      // materialized set (groupMember) + membersCount. Zero queries to WhatsApp.
      // Pool dedup (once/event). Recalibrating the absolute value is left to the
      // reconcile (connect/Refresh), not to a pull here.
      const now = Date.now();
      const key = `${e.jid}|${e.author}|${[...e.participants].sort().join(",")}|${e.delta}`;
      if (!deltaUnseen(key, now)) return;
      const salt = await saltOfAccount(accountId);
      if (!salt || e.participants.length === 0) return;
      const group = await withAccount(
        accountId,
        (tx) =>
          tx.group.findUnique({
            where: { accountId_jid: { accountId, jid: e.jid } },
            select: { id: true, state: true },
          }),
        prisma,
      );
      // not discovered yet, or DISABLED (INERT → freeze the member set).
      if (!group || !isGroupActive(group.state)) return;
      const groupId = group.id;
      const hashes = e.participants.map((p) => hashPseudonym(salt, p));
      const action = e.delta > 0 ? ("joined" as const) : ("left" as const);
      const ts = new Date();
      await withAccount(
        accountId,
        async (tx) => {
          await tx.memberEvent.createMany({
            data: hashes.map((h) => ({ accountId, groupId, userHash: h, action, ts })),
          });
          // change = the REAL number of rows changed in groupMember (not the
          // payload size: createMany skipDuplicates may insert fewer; deleteMany
          // may find 0). It's the true set delta.
          let change: number;
          if (action === "joined") {
            const r = await tx.groupMember.createMany({
              data: hashes.map((h) => ({ accountId, groupId, userHash: h })),
              skipDuplicates: true,
            });
            change = r.count;
          } else {
            const r = await tx.groupMember.deleteMany({
              where: { groupId, userHash: { in: hashes } },
            });
            change = -r.count;
          }
          // INCREMENTAL membersCount by the real change — NOT an absolute COUNT:
          // if groupMember hasn't been seeded by a reconcile yet, COUNT would
          // zero the real value (audit #5/#14). Anchored to COUNT by the reconcile,
          // both converge. Since change ≤ existing rows, it never goes negative.
          if (change !== 0) {
            await tx.group.update({
              where: { id: groupId },
              data: { membersCount: { increment: change } },
            });
          }
        },
        prisma,
      );
    },
    // Callbacks → publisher (was just console.log). The state machine doesn't change.
    // Meaningful session transitions are ALSO appended to the chip event log (Registros)
    // so the operator can see WHY a chip dropped. The QR is intentionally NOT logged (it
    // regenerates every ~30s while pairing — pure noise; it's already live in Conexão).
    // The open/reconnect/drop events are emitted by ChipSession (recordEvent dep) because
    // only it distinguishes a fresh pairing from a reconnect-after-drop. recordChipEvent
    // is best-effort (never throws).
    publishQr: (qr) => pub.session(chipId, "qr", { qr }),
    discardCredential: async () => {
      await prisma.chipAuth.deleteMany({ where: { chipId } });
      pub.session(chipId, "logged_out", {});
      void recordChipEvent(accountId, { chipId, type: "session_logged_out", detail: "Sessão encerrada no aparelho" });
    },
    notify: (type) => {
      if (type === "chip_parked") {
        pub.session(chipId, "parked", {});
        void recordChipEvent(accountId, { chipId, type: "session_parked", detail: "Estacionado após falhas de conexão" });
      }
    },
    wakeConsumption: () => {
      // onOpen → session open: the consumption loop respects sessionOpen(). Publishes
      // "open" SYNCHRONOUSLY (the UI leaves the QR right away, without waiting on a
      // query) and the initial balance right after (async, best-effort).
      pub.session(chipId, "open", {});
      void publishCurrentBalance();
    },
    // The chip event log seam: session.ts emits session_open / session_reconnect (it
    // knows which) and session_drop (with the disconnect reason).
    recordEvent: (type, detail) =>
      void recordChipEvent(accountId, { chipId, type, detail }),
  });

  // JID per group — filled by discovery (reconcileMembership); fallback below.
  const jidCache = new Map<string, Jid>();
  const groupJid = (group: GroupId): Jid => jidCache.get(group) ?? (`${group}@g.us` as Jid);

  // Effective limit + day balance.
  const chipRow = await prisma.chip.findUnique({ where: { id: chipId } });
  // Cadence active-window basis defaults to the whole day (24h). A separate phase
  // redesigns cadence; until then the account-wide window is not a config input.
  const windowHours = DEFAULT_ACTIVE_WINDOW_HOURS;
  const effectiveLimit = chipRow?.effectiveLimitToday ?? 200;
  cadence.configure(chipId, cadenceConfigOfChip(chipRow, windowHours, effectiveLimit));
  const day = () => dayInTz(new Date(), accountTz);
  const dayStr = (): string => day().toISOString().slice(0, 10);
  await ensureDayBalance({ db: prisma }, accountId, chipId, day(), effectiveLimit);

  const publishCurrentBalance = async (): Promise<number> => {
    const r = await remainingBalance({ db: prisma }, accountId, chipId, day());
    pub.balance(chipId, r, dayStr());
    return r;
  };

  // C12 — REVOKE-ON-CONFIRM. Controls/revert deps for the post-ack hook: the
  // ack confirms a job that controls may have marked "revogacao_pendente"
  // (in flight). `transportByChip` resolves the number that DISPATCHED (via the
  // supervisor's registry — may not be this chip); `groupJid` reads the group's
  // jid from the DB. Idempotent: no pending item → no-op.
  const revertDeps: RevertDeps = {
    db: prisma,
    queue: { cancel: (accountId, target) => queue.cancel(accountId as AccountId, target) },
    transportByChip: (chipId) => opts.transportByChip?.(chipId) ?? null,
    groupJid: async (groupId) => {
      const g = await prisma.group.findUnique({
        where: { id: groupId },
        select: { jid: true },
      });
      return g?.jid ?? null;
    },
    notif: createNotifPort(accountId),
  };

  const runner = new ChipRunner({
    chip: { id: chipId, accountId, groupJid },
    queue,
    transport,
    dispatchStore,
    cadence,
    lanes: () => lanes,
    // ELIGIBLE CAMPAIGNS — the active campaigns whose target groups intersect this
    // chip's CURRENT lanes, each with the account tz the GCRA gate evaluates the
    // window in. Ordered by their oldest pending campaign job (anti-starvation:
    // recovers the global FIFO fairness across campaigns). Re-derived live each
    // tick from `lanes` so it tracks chips entering/leaving groups.
    eligibleCampaigns: () => eligibleCampaignsForLanes(accountId, accountTz, lanes as string[]),
    // INDEPENDENT blast tz — same account tz `eligibleCampaignsForLanes` hardcodes,
    // but decoupled so a quick_blast fires even with no active campaign.
    accountTz: () => accountTz,
    sessionOpen: () => session.operable(),
    remainingBalance: () => remainingBalance({ db: prisma }, accountId, chipId, day()),
    day,
    leaseTtlMs: LEASE_TTL_MS,
    // Post-ack: publishes live balance to the edge + logs the send to the chip event
    // log (Registros). Both best-effort.
    onSendOk: (_chipId, groupId) => {
      void publishCurrentBalance();
      void recordChipEvent(accountId, { chipId, type: "send", detail: "Envio realizado", groupId: groupId as string });
    },
    // Post-ack: fires revoke-on-confirm (C12). Best-effort/idempotent.
    onAckConfirmed: (jobId) =>
      void revokeOnConfirm(revertDeps, accountId, jobId as string).catch((e) =>
        console.error(`[${APP_NAME}] revoke-on-confirm ${jobId}`, e),
      ),
    // NotParticipant on send = proof the chip left the group → participates=false
    // (and membership=left if no remaining chip covers it). Self-heals without a pull.
    onNotParticipant: (_accountId, groupId) =>
      void withAccount(
        accountId,
        async (tx) => {
          const { leftUncovered, changed } = await dropChipParticipation(
            tx,
            accountId,
            chipId,
            groupId as string,
          );
          if (leftUncovered) {
            // group lost its last cover → cancel its pending+unlocked jobs in-tx so
            // none lingers unclaimable (parity with the reaper; this seam used to
            // skip the cancel and stall PASSO 1's round-completion guard).
            await cancelGroupJobs(tx, accountId, groupId as string, "not-participant left");
          }
          if (changed)
            void recordChipEvent(accountId, { chipId, type: "group_left", detail: "Não é mais participante (detectado no envio)", groupId: groupId as string });
        },
        prisma,
      ).catch((e) => console.error(`[${APP_NAME}] not-participant ${groupId}`, e)),
  });

  await session.start();

  // Retain + supervise the consumption loop. `alive` flips false the moment run()
  // settles (clean exit on abort) OR rejects (run() now guards each tick, but an
  // unexpected escape must still be visible). The supervisor reads isAlive() to
  // detect a dead loop while the chip is still nominally active and recreate it.
  let alive = true;
  void runner
    .run(chipSignal)
    .catch((e) => {
      console.error(`[${APP_NAME}] runner ${chipId} crashed`, e);
    })
    .finally(() => {
      alive = false;
    });

  return {
    runner,
    session,
    transport,
    isAlive: () => alive,
    // A7 — recomputes the cadence floor live (ramp step / daily reset).
    reconfigureCadence: (cfg) => cadence.configure(chipId, cfg),
    // FAILOVER — supervisor pushes the latest chipLanes each tick (health-aware).
    setLanes: (next) => {
      lanes = next;
    },
    // "Refresh" button: fetch + reconcile + UPDATES the runner's live state.
    // Same sequence as the discovery callback (reconcileMembership), which keeps
    // the jidCache and `lanes` consistent (audit #5/#6).
    resyncMembership: async () => {
      const snap = await transport.readParticipatingGroups();
      const { groups: upserted, reaped } = await reconcileMembershipDb(
        accountId,
        chipId,
        snap,
      );
      for (const g of upserted) jidCache.set(g.id, g.jid as unknown as Jid);
      await assigner.recalculate(accountId);
      lanes = await assigner.chipLanes(accountId, chipId);
      void recordChipEvent(accountId, {
        chipId,
        type: "membership_sync",
        detail: `Sincronizou ${upserted.length} grupos${reaped ? ` (${reaped} saíram)` : ""}`,
      });
      return { groups: upserted.length, reaped };
    },
    stop: async () => {
      // Take the chip down: ABORTS this runner's loop (stops consumption) and
      // DESTROYS the socket (session.lostLease → transport.destroy + disconnected
      // state). Without the abort+destroy the zombie runner would keep dispatching
      // for a disabled chip and the Baileys socket would dangle.
      acChip.abort();
      session.stop();
      unsubPairingCode();
      unsubReceipts();
      unsubInbound();
      try {
        await session.lostLease();
      } catch (e) {
        console.error(`[${APP_NAME}] stop chip ${chipId}`, e);
      }
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Reaper singleton per account — clock-driven loop.
// ───────────────────────────────────────────────────────────────────────────
export function startReaper(opts: {
  accountId: string;
  accountTz: string;
  intervalMs: number;
  signal: AbortSignal;
  queue: Queue;
}): { stop: () => void } {
  // Injected notifications port: the reaper's coverage sweeper emits
  // `grupo_descoberto` (and the post-send branch emits `despacho_incerto`).
  const reaper = new Reaper({
    db: prisma,
    queue: opts.queue,
    accountTz: opts.accountTz,
    notif: createNotifPort(opts.accountId),
  });
  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await reaper.tick(opts.accountId);
      } catch (e) {
        console.error(`[${APP_NAME}] reaper`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // the root AbortSignal ends the while.
}

// ───────────────────────────────────────────────────────────────────────────
// COMMISSION SCHEDULER (C9) — pulls the ACCOUNT's Shopee report (live +
// validated) and reconciles into `commission` (idempotent by conversionId). Only
// runs with ACTIVE account keys (no keys → no affiliate → no report). The
// reconciliation LOGIC is pure/idempotent (@divulga/domain); here only the
// SCHEDULE + the paginated pull. Moving window ≤90d (7d covers last-click). Best-effort.
// ───────────────────────────────────────────────────────────────────────────
export function startCommissionScheduler(opts: {
  accountId: string;
  intervalMs: number;
  signal: AbortSignal;
}): { stop: () => void } {
  const tick = async (): Promise<void> => {
    const cc = await decryptedAccountKeys(opts.accountId);
    if (!cc || cc.state !== "active") return; // no active keys → no report.

    const shopee = createShopeeFromEnv({ accountKeys: cc.keys, accountKeysState: "active" });
    if (!shopee.account) return; // central-only facade (defensive).

    const until = new Date();
    const since = new Date(until.getTime() - 7 * 86_400_000); // 7d moving window (≤90d).

    // subId1 → internal campaign_id (append-only inverse map). The reconciliation
    // resolves the group (subId2) via subid_mapa internally.
    const resolveCampaign = async (subId1: string): Promise<string> =>
      (await readSubidCampaignMap(opts.accountId, subId1)) ?? subId1;

    // Pulls live and validated. The validated one advances the state live→validated
    // and feeds the "off-platform" bucket (total validated vs. attributed).
    // NB: the validatedReport has NO time window — it SWEEPS the ENTIRE validated
    // set (since/until are ignored in that mode); the reconciliation is idempotent
    // by conversionId, so re-sweeping is safe.
    for (const mode of ["live", "validado"] as const) {
      const conversions = await shopee.account.pullCommissionReport({ since, until, mode });

      // Pre-resolves the subId1→campaign map for this pull's conversions (the
      // reconciliation's resolver is SYNCHRONOUS; pre-loads it async here).
      const map = new Map<string, string>();
      for (const c of conversions) {
        const sub1 = c.utmContent.split("-")[0]?.trim();
        if (sub1 && !map.has(sub1)) map.set(sub1, await resolveCampaign(sub1));
      }

      await reconcileCommission(
        opts.accountId,
        { since, until, conversions },
        {
          campaignIdResolver: (subId1) => map.get(subId1) ?? subId1,
          onAnomaly: (i) =>
            console.warn(`[${APP_NAME}] commission attribution anomaly`, i),
        },
      );

      // Off-platform bucket: validatedReport total vs. attributed.
      if (mode === "validado") {
        const totalValidated = conversions.reduce(
          (acc, c) => acc + (c.validatedRevenue ?? 0),
          0,
        );
        await registerOffPlatformCommission(
          opts.accountId,
          { since, until },
          totalValidated,
        );
      }
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] scheduler-commission`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // the root AbortSignal ends the while.
}

// ───────────────────────────────────────────────────────────────────────────
// SHOPEE HEALTH-CHECK (C8) — periodic probe of the account's keys. Mirrors the
// router config health-check: decrypt at the edge + signed probe + updates the
// state (active→invalid/no_access when access is lost IN OPERATION → notifies),
// and invalidates the account's ShopeeClient cache. Best-effort; a transient
// (null) does not downgrade. (integracao-shopee §Ciclo de vida "on connect AND
// periodically".)
// ───────────────────────────────────────────────────────────────────────────
export function startShopeeHealthCheck(opts: {
  accountId: string;
  intervalMs: number;
  signal: AbortSignal;
}): { stop: () => void } {
  const notif = createNotifPort(opts.accountId);

  const tick = async (): Promise<void> => {
    const keys = await prisma.accountShopeeKey.findMany({
      where: { accountId: opts.accountId },
    });
    for (const key of keys) {
      // Probing only makes sense for keys that can become active (active/no_access).
      if (key.state === "revoked") continue;

      let appSecret: string;
      try {
        const blob = JSON.parse(key.appSecretRef) as EncryptedBlob;
        appSecret = decrypt(blob, keyProviderFromEnv()).toString("utf8");
      } catch (e) {
        console.error(`[${APP_NAME}] health-check decrypt ${key.id}`, e);
        continue;
      }

      const realState = await probeAccountKeys(
        { appId: key.appId, appSecret },
        transportFetch(),
      );
      const newState = realState ?? key.state; // transient → keep.
      if (newState === key.state) {
        // only stamps the check (no state change).
        await withAccount(
          opts.accountId,
          (tx) =>
            tx.accountShopeeKey.update({
              where: { id: key.id },
              data: { healthCheckAt: new Date() },
            }),
          prisma,
        );
        continue;
      }

      await withAccount(
        opts.accountId,
        (tx) =>
          tx.accountShopeeKey.update({
            where: { id: key.id },
            data: { state: newState, healthCheckAt: new Date() },
          }),
        prisma,
      );
      invalidateShopeeAccount(opts.accountId);

      // active → non-active IN OPERATION → pauses + notifies.
      if (key.state === "active" && newState !== "active") {
        await notif.emit({ type: "shopee_keys_failed", entityRef: opts.accountId });
      }
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] health-check-shopee`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // the root AbortSignal ends the while.
}

// ───────────────────────────────────────────────────────────────────────────
// C14a — INVITE-CACHE SCHEDULER (invite router). Populates
// `group_invite_cache` (stable invite code) + `group.members_count` by reading,
// via a LIVE ADMIN chip of the group, groupInviteCode/groupMetadata — and
// reconciles the `espaco_estimado` of each convite_link_grupo
// (Router.reconcileSpace). The click on the redirector is CACHE-ONLY (doesn't
// talk to WhatsApp); this loop is the ONLY one that talks to the live transport.
// Best-effort per group (a broken group doesn't stall the tick); TTL debounce so
// it doesn't hammer the socket (a read = traffic, anti-ban).
// (roteador-de-convite.md §Conversa com; DESIGN A17/C14a)
// ───────────────────────────────────────────────────────────────────────────

/** type-guard: does the live transport also satisfy the group-reader port? */
function isGroupReader(t: Transport): t is Transport & GroupReaderTransport {
  return (
    typeof (t as Partial<GroupReaderTransport>).readInviteCode === "function" &&
    typeof (t as Partial<GroupReaderTransport>).readGroupMetadata === "function"
  );
}

/**
 * Resolves a LIVE group reader from an ADMIN chip of the group. Tries the chips
 * marked `is_admin` first; absent that (bootstrap), falls back to the ones that
 * `participate` and discovers the admin from the read itself (amAdmin) — recording
 * the flag for the next ticks. Returns null if no live chip is admin.
 */
async function resolveAdminReader(
  accountId: string,
  groupId: string,
  jid: string,
  registry: ChipsRegistry,
): Promise<(Transport & GroupReaderTransport) | null> {
  // 1st choice: chips already known as admin (fast, no extra read).
  const admins = await prisma.chipGroup.findMany({
    where: { groupId, isAdmin: true, canSend: true },
    select: { chipId: true },
  });
  for (const { chipId } of admins) {
    const t = registry.transportOf(chipId);
    if (t && isGroupReader(t)) return t;
  }

  // Bootstrap: no one marked admin (or the marked ones are dead). Probes the chips
  // that participate, testing amAdmin via groupMetadata; records the flag on a hit.
  const candidates = await prisma.chipGroup.findMany({
    where: { groupId, participates: true, canSend: true },
    select: { chipId: true },
  });
  for (const { chipId } of candidates) {
    const t = registry.transportOf(chipId);
    if (!t || !isGroupReader(t)) continue;
    try {
      const md = await t.readGroupMetadata(jid as Jid);
      // Persists what the read revealed (admin/non-admin) for the next ticks.
      await withAccount(
        accountId,
        (tx) =>
          tx.chipGroup.update({
            where: { chipId_groupId: { chipId, groupId } },
            data: { isAdmin: md.amAdmin },
          }),
        prisma,
      );
      if (md.amAdmin) return t;
    } catch {
      // chip dropped / read failed → tries the next candidate.
    }
  }
  return null;
}

/**
 * InviteTransportReader (domain port) wired to the live-chips registry: matches
 * `Router.reconcileSpace` (and the live-read path) to the resolved admin. Used
 * ONLY in the worker — the redirector uses a cache-only reader.
 */
function createInviteReader(
  accountId: string,
  registry: ChipsRegistry,
): InviteTransportReader {
  const groupJid = (groupId: string): Promise<string> =>
    prisma.group
      .findUniqueOrThrow({ where: { id: groupId }, select: { jid: true } })
      .then((g) => g.jid);
  return {
    async readInviteCode(groupId) {
      const jid = await groupJid(groupId);
      const reader = await resolveAdminReader(accountId, groupId, jid, registry);
      if (!reader) throw new Error("no live admin chip");
      const md = await reader.readGroupMetadata(jid as Jid);
      if (!md.amAdmin) throw new Error("non-admin chip");
      return reader.readInviteCode(jid as Jid);
    },
    async readMemberCount(groupId) {
      const jid = await groupJid(groupId);
      const reader = await resolveAdminReader(accountId, groupId, jid, registry);
      if (!reader) throw new Error("no live admin chip");
      return (await reader.readGroupMetadata(jid as Jid)).members;
    },
  };
}

export function startInviteCacheScheduler(opts: {
  accountId: string;
  intervalMs: number;
  /** Invite code TTL (revalidates the code). Default 24h. */
  inviteTtlMs?: number;
  /** Member-count TTL (revalidates space). Default 5min. */
  membersTtlMs?: number;
  signal: AbortSignal;
  chipsRegistry: ChipsRegistry;
}): { stop: () => void } {
  const inviteTtlMs = opts.inviteTtlMs ?? 24 * 60 * 60 * 1000;
  const membersTtlMs = opts.membersTtlMs ?? 5 * 60 * 1000;
  const notif = createNotifPort(opts.accountId);
  // One Router to reuse reconcileSpace (idempotent) over the group's links.
  const reader = createInviteReader(opts.accountId, opts.chipsRegistry);
  const router = new Router({ db: prisma, transport: reader, inviteTtlMs, membersTtlMs });

  const tick = async (): Promise<void> => {
    const now = Date.now();
    // Universe: only the groups that SOME convite_link references (the only ones
    // the router routes), active and still members. The rest cost no read.
    const groups = await prisma.group.findMany({
      where: {
        accountId: opts.accountId,
        state: "active",
        membership: { notIn: ["left", "ineligible"] },
        inviteLinkGroups: { some: {} },
      },
      select: {
        id: true,
        jid: true,
        membersCountReadAt: true,
        inviteCache: { select: { readAt: true, valid: true } },
      },
    });

    for (const g of groups) {
      if (opts.signal.aborted) return;
      // TTL debounce: valid and fresh invite cache AND fresh count → skips.
      const inviteFresh =
        g.inviteCache?.valid === true &&
        g.inviteCache.readAt.getTime() >= now - inviteTtlMs;
      const membersFresh =
        g.membersCountReadAt != null &&
        g.membersCountReadAt.getTime() >= now - membersTtlMs;
      if (inviteFresh && membersFresh) continue;

      try {
        const adm = await resolveAdminReader(opts.accountId, g.id, g.jid, opts.chipsRegistry);
        if (!adm) {
          // No live admin chip → tombstone (ineligible until it reappears) + notif.
          await withAccount(
            opts.accountId,
            (tx) =>
              tx.groupInviteCache.upsert({
                where: { groupId: g.id },
                update: { valid: false },
                create: {
                  groupId: g.id,
                  accountId: opts.accountId,
                  inviteCode: "",
                  readAt: new Date(),
                  valid: false,
                },
              }),
            prisma,
          );
          await notif.emit({ type: "group_without_admin_chip", entityRef: g.id });
          continue;
        }

        const md = await adm.readGroupMetadata(g.jid as Jid);
        if (!md.amAdmin) {
          // The resolver already tries admins; landing here = race (lost admin). Skips.
          continue;
        }
        const code = await adm.readInviteCode(g.jid as Jid);

        const ts = new Date();
        await withAccount(
          opts.accountId,
          async (tx) => {
            await tx.groupInviteCache.upsert({
              where: { groupId: g.id },
              update: { inviteCode: code, readAt: ts, valid: true },
              create: {
                groupId: g.id,
                accountId: opts.accountId,
                inviteCode: code,
                readAt: ts,
                valid: true,
              },
            });
            await tx.group.update({
              where: { id: g.id },
              data: { membersCount: md.members, membersCountReadAt: ts },
            });
          },
          prisma,
        );

        // Reconciles the estimated space of each link serving this group (from the
        // fresh member snapshot). Idempotent; off the click path. MUST run under
        // withAccount — invite_link_group is now RLS-protected, so a raw read returns
        // 0 rows (the GUC is unset) and the reconcile would silently never run.
        const links = await withAccount(
          opts.accountId,
          (tx) =>
            tx.inviteLinkGroup.findMany({
              where: { groupId: g.id },
              select: { inviteLinkId: true },
            }),
          prisma,
        );
        for (const { inviteLinkId } of links) {
          await router.reconcileSpace(opts.accountId, inviteLinkId);
        }
      } catch (e) {
        // A broken group doesn't stall the tick.
        console.error(`[${APP_NAME}] invite-cache group ${g.id}`, e);
      }
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] scheduler-invite-cache`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // the root AbortSignal ends the while.
}

// ───────────────────────────────────────────────────────────────────────────
// WARMUP RAMP (C5/A7) — advances the curve (~7 days warming→warmed), recomputes
// `effectiveLimitToday`, persists it into the day balance, and reconfigures the
// live chip's cadence. The curve is PURE (warmupCurve/daysElapsed in
// @divulga/domain); here only the SCHEDULE + persistence. The curve advances at
// most once/day → cheap tick (~60s). Best-effort; a chip without ramp on is ignored.
// ───────────────────────────────────────────────────────────────────────────
export function startWarmupRamp(opts: {
  accountId: string;
  accountTz: string;
  intervalMs: number;
  signal: AbortSignal;
  chipsRegistry: ChipsRegistry;
}): { stop: () => void } {
  const tick = async (): Promise<void> => {
    const now = new Date();
    const day = dayInTz(now, opts.accountTz);
    const windowHours = DEFAULT_ACTIVE_WINDOW_HOURS;

    const chips = await prisma.chip.findMany({
      where: { accountId: opts.accountId, state: "active", warmupOn: true },
    });
    for (const chip of chips) {
      if (!chip.rampStart) continue; // ramp on but no start → ignores.
      const days = daysElapsed(chip.rampStart, now, opts.accountTz);
      const warmed = days >= 7;
      const newLimit = warmed
        ? chip.dailyLimit
        : warmupCurve(days, chip.dailyLimit);

      // Only persists/recomputes when the effective limit changes (idempotent).
      if (newLimit === chip.effectiveLimitToday && (!warmed || chip.rampState === "warmed")) {
        continue;
      }
      await withAccount(
        opts.accountId,
        (tx) =>
          tx.chip.update({
            where: { id: chip.id },
            data: {
              effectiveLimitToday: newLimit,
              rampState: warmed ? "warmed" : "warming",
            },
          }),
        prisma,
      );
      // Reflects in the day balance (preserves consumed — only updates the effective limit).
      await ensureDayBalance({ db: prisma }, opts.accountId, chip.id as ChipId, day, newLimit);
      // Registros: the warmup advanced the chip's daily ceiling.
      void recordChipEvent(opts.accountId, {
        chipId: chip.id,
        type: "warmup_step",
        detail: warmed
          ? `Aquecimento concluído — teto ${newLimit}/dia`
          : `Aquecimento dia ${Math.min(days + 1, 7)}/7 — teto ${newLimit}/dia`,
      });
      // A7 — recomputes the live chip's cadence (the floor depends on the day limit).
      opts.chipsRegistry
        .handle(chip.id)
        ?.reconfigureCadence(cadenceConfigOfChip(chip, windowHours, newLimit));
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] ramp`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // the root AbortSignal ends the while.
}

// ───────────────────────────────────────────────────────────────────────────
// DAILY RESET (C6/A7) — detects the day rollover in the account's TIMEZONE;
// creates the new day's balance row (consumed:0), and recomputes the cadence.
// The LOGIC (ensureDayBalance/dayInTz) already exists; here only the SCHEDULE +
// the rollover detection (in-memory `lastDay` state). The runner loop re-evaluates
// balance each tick, so the row just needs to exist to "wake consumption".
// Minute granularity is enough.
// ───────────────────────────────────────────────────────────────────────────
export function startDailyReset(opts: {
  accountId: string;
  accountTz: string;
  intervalMs: number;
  signal: AbortSignal;
  chipsRegistry: ChipsRegistry;
}): { stop: () => void } {
  let lastDay = dayInTz(new Date(), opts.accountTz).toISOString().slice(0, 10);

  const tick = async (): Promise<void> => {
    const day = dayInTz(new Date(), opts.accountTz);
    const dayStr = day.toISOString().slice(0, 10);
    if (dayStr === lastDay) return; // same day → no-op.

    const windowHours = DEFAULT_ACTIVE_WINDOW_HOURS;

    const chips = await prisma.chip.findMany({
      where: { accountId: opts.accountId, state: "active" },
    });
    for (const chip of chips) {
      // Uses the current effectiveLimitToday (already reflects the day's ramp step).
      const limit = chip.effectiveLimitToday;
      await ensureDayBalance({ db: prisma }, opts.accountId, chip.id as ChipId, day, limit);
      // A7 — recomputes the live chip's cadence for the new day's limit.
      opts.chipsRegistry
        .handle(chip.id)
        ?.reconfigureCadence(cadenceConfigOfChip(chip, windowHours, limit));
    }
    lastDay = dayStr;
  };

  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] daily-reset`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // the root AbortSignal ends the while.
}

// ───────────────────────────────────────────────────────────────────────────
// BLAST FEEDBACK — registers ONE `onTerminal` listener on the SAME Queue and
// publishes the per-group status of the quick blast. Resolves groupId + source
// via the TerminalFeedback itself (batch_id = blast_id for the quick-blast
// source) + the job's groupId. Singleton per process (NOT per chip).
// ───────────────────────────────────────────────────────────────────────────
export function startBlastFeedback(opts: {
  accountId: string;
  publisher: SsePublisher;
  queue: Queue;
}): Unsubscribe {
  return opts.queue.onTerminal((f: TerminalFeedback) => {
    void resolveAndPublishBlast(opts.publisher, f);
  });
}

async function resolveAndPublishBlast(
  pub: SsePublisher,
  f: TerminalFeedback,
): Promise<void> {
  if (f.source.type !== "quick_blast") return; // only the quick blast has /stream/disparos/:id.
  const job = await prisma.job.findUnique({
    where: { jobId: f.job_id as string },
    select: { groupId: true },
  });
  if (!job) return;
  // (a) publishes the per-group terminal on SSE (the web aggregates N/M live).
  pub.blastTerminal(f.batch_id as string, job.groupId, f.state);
  // (b) A4 — AGGREGATES and CLOSES the batch: recomputes the `blast.aggregateStatus`
  //     from the batch's jobs and fixes ✅/⚠️/❌ when ALL finish (sibling of the
  //     campaign). Without it the blast stayed `enviando` forever. Idempotent.
  await countBlastTerminal(
    { db: prisma },
    { accountId: f.account_id as string, blastId: f.batch_id as string },
  );
}

// ───────────────────────────────────────────────────────────────────────────
// CAMPAIGN FEEDBACK — sibling of the blast feedback: registers ONE `onTerminal`
// listener on the SAME Queue and, for each source=campaign terminal, closes the
// cycle. Reuses the pure LOGIC from @divulga/domain (testable); here only orchestrates:
//   (a) resolveTerminalReservation — reservation attempt → definitive|released;
//   (b) countCampaignTerminal — aggregates into campanha_link_status and closes
//       ✅/⚠️/❌ when ALL the link's groups finish (not at enqueue).
// Matches product+cycle by jobId via reserva_cooldown (which already carries them)
// — avoids parsing the jobId or extending the TerminalFeedback envelope. Singleton
// per process (NOT per chip). `applyReaction` applies the react on WhatsApp (best-effort).
// ───────────────────────────────────────────────────────────────────────────
export function startCampaignFeedback(opts: {
  accountId: string;
  queue: Queue;
  /** Applies the final ⌛→✅/⚠️/❌ reaction in the entry group (best-effort). Optional. */
  applyReaction?: (linkStatusId: string, reaction: "check" | "warn" | "x") => void;
}): Unsubscribe {
  return opts.queue.onTerminal((f: TerminalFeedback) => {
    void reactCampaignTerminal(opts, f).catch((e) =>
      console.error(`[${APP_NAME}] campaign feedback`, e),
    );
  });
}

async function reactCampaignTerminal(
  opts: {
    accountId: string;
    applyReaction?: (linkStatusId: string, reaction: "check" | "warn" | "x") => void;
  },
  f: TerminalFeedback,
): Promise<void> {
  if (f.source.type !== "campaign") return; // the quick blast has another handler.

  // Resolves product+cycle by jobId (reserva_cooldown already carries them; index
  // @@index([jobId])). Immutable — read ONCE at the start.
  const reservation = await prisma.cooldownReservation.findFirst({
    where: { jobId: f.job_id as string },
    select: { canonicalProductId: true, cooldownCycle: true },
  });
  if (!reservation) return; // no reservation (not a cooldown campaign) → nothing to close.

  const accountId = f.account_id as string;
  const delivered = f.state === "delivered";

  // (a) FIRST resolve the reservation's cycle (idempotent CAS).
  await resolveTerminalReservation({ db: prisma }, {
    accountId,
    jobId: f.job_id as string,
    delivered,
  });

  // (b) THEN counts the terminal and closes the link-status by aggregation.
  const { closed } = await countCampaignTerminal({ db: prisma }, {
    accountId,
    campaignId: f.batch_id as string,
    canonicalProductId: reservation.canonicalProductId,
    cycle: reservation.cooldownCycle,
    delivered,
  });

  // Final react on WhatsApp (best-effort): only when THIS terminal CLOSED the link.
  if (closed && opts.applyReaction) {
    const cls = await prisma.campaignLinkStatus.findFirst({
      where: {
        campaignId: f.batch_id as string,
        canonicalProductId: reservation.canonicalProductId,
        cooldownCycle: reservation.cooldownCycle,
      },
      select: { id: true },
    });
    if (cls) opts.applyReaction(cls.id, closed);
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Chips SUPERVISOR — brings ChipRunners up/down by DB poll (dev). A chip NEEDS a
// runner when it's `active` OR pairing (`qr_pending`). PROD: swap the poll for
// LISTEN/NOTIFY of `connect` — // WIRE-PROD.
// ───────────────────────────────────────────────────────────────────────────
export function startChipsSupervisor(opts: {
  accountId: string;
  accountTz: string;
  keys: KeyProvider;
  intervalMs: number;
  signal: AbortSignal;
  publisher: SsePublisher;
  queue: Queue;
}): { stop: () => Promise<void>; registry: ChipsRegistry } {
  const active = new Map<string, RunnerHandle>();

  // FAILOVER — recomputes each running chip's health-aware lanes per tick (any
  // eligible participant claims a downed primary's groups; the primary resumes on
  // recovery). One `chipLanes` query per running chip per tick (cheap).
  const assigner = new Assigner({ db: prisma });

  // Registry exposed to the schedulers (ramp/reset → recompute cadence; revert →
  // revoke by the number that dispatched). Reads the live Map by closure.
  const registry: ChipsRegistry = {
    handle: (chipId) => active.get(chipId),
    transportOf: (chipId) => active.get(chipId)?.transport ?? null,
    all: () => [...active.entries()].map(([chipId, handle]) => ({ chipId, handle })),
  };

  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      let wantSet: Set<string> | undefined;
      try {
        const want = await prisma.chip.findMany({
          where: {
            accountId: opts.accountId,
            OR: [{ state: "active" }, { sessionState: "qr_pending" }],
          },
          select: { id: true, sessionState: true },
        });
        wantSet = new Set(want.map((c) => c.id));

        // BRINGS UP the missing ones. Each boot in its OWN try/catch: a broken
        // chip (corrupted auth etc.) does NOT block the boot of the others nor
        // this tick's DOWN phase.
        for (const c of want) {
          const existing = active.get(c.id);
          if (existing) {
            // DEAD-LOOP RECOVERY (before the zombie check): the chip row is still
            // active and the session may still be open, but the consumption loop
            // has settled/rejected (run() promise no longer alive). Map-membership
            // + session state can't see this — without an explicit teardown the
            // dead runner sits in the map forever and jobs pile up. Tear it down
            // and drop it so it gets recreated on this tick (the boot below) or the
            // next.
            if (!existing.isAlive()) {
              console.error(`[${APP_NAME}] supervisor: chip ${c.id} runner dead, recreating`);
              active.delete(c.id);
              await existing.stop();
              // fall through to the boot below — recreate fresh this tick.
            } else {
              // A LIVE runner but in a TERMINAL state (logged_out/parked) = ZOMBIE:
              // doesn't recover on its own. Only take it down to recreate fresh
              // (which emits a new QR) WHEN the user requested re-pairing
              // (DB=qr_pending, via the Connect button). Otherwise (logged out and
              // idle, no request) leave it alone — "no auto-resolve". Without this,
              // logout→Connect never shows a QR: the zombie stays in the map and the
              // `continue` blocks the re-boot.
              const st = existing.session.currentState();
              const zombieRequestingQr =
                (st === "logged_out" || st === "parked") &&
                c.sessionState === "qr_pending";
              if (!zombieRequestingQr) continue;
              active.delete(c.id);
              await existing.stop();
            }
          }
          try {
            active.set(
              c.id,
              await startChip({
                accountId: opts.accountId,
                chipId: c.id as ChipId,
                accountTz: opts.accountTz,
                keys: opts.keys,
                signal: opts.signal,
                queue: opts.queue,
                publisher: opts.publisher,
                // C12 — revert resolves the transport of the number that dispatched
                // via the live registry (may not be the chip that received the ack).
                transportByChip: (chipId) => registry.transportOf(chipId),
              }),
            );
          } catch (e) {
            console.error(`[${APP_NAME}] supervisor: boot chip ${c.id}`, e);
          }
        }
      } catch (e) {
        console.error(`[${APP_NAME}] supervisor`, e);
      }
      // BRINGS DOWN the ones that left (disable/archive/terminal logout). OUTSIDE
      // the UP phase's try: tearing down a chip that left never depends on the
      // boot/poll succeeding. Only runs if this tick's poll succeeded (wantSet defined).
      if (wantSet) {
        for (const [id, h] of [...active]) {
          if (!wantSet.has(id)) {
            active.delete(id);
            await h.stop();
          }
        }
      }

      // FAILOVER — refresh each running chip's lanes from the health-aware
      // `chipLanes` (reads the DB `session_state`/`state`). When a primary chip
      // goes down its groups appear in EVERY eligible participant's lanes within
      // this tick (they race to claim; SKIP LOCKED keeps it ≤1); when the primary
      // recovers they drop again. Best-effort: a failed lanes read for one chip
      // never aborts the tick.
      for (const [id, h] of active) {
        try {
          h.setLanes(await assigner.chipLanes(opts.accountId, id as ChipId));
        } catch (e) {
          console.error(`[${APP_NAME}] supervisor: lanes refresh chip ${id}`, e);
        }
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return {
    registry,
    stop: async () => {
      const handles = [...active.values()];
      active.clear();
      await Promise.all(handles.map((h) => h.stop()));
    },
  };
}

// GC SCHEDULER — 30-day rolling window of metric events (LGPD + scale). Simple
// DELETE (modest volume; partitioning only if scale demands it). Does NOT touch
// groupMember (it's current state, not a time series). Account-scoped.
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export function startGcScheduler(opts: {
  accountId: string;
  intervalMs: number;
  signal: AbortSignal;
}): { stop: () => void } {
  const tick = async (): Promise<void> => {
    const cutoff = new Date(Date.now() - RETENTION_MS);
    await withAccount(
      opts.accountId,
      async (tx) => {
        await tx.clickEvent.deleteMany({
          where: { accountId: opts.accountId, ts: { lt: cutoff } },
        });
        await tx.inviteClickEvent.deleteMany({
          where: { accountId: opts.accountId, ts: { lt: cutoff } },
        });
        await tx.readReceipt.deleteMany({
          where: { accountId: opts.accountId, createdAt: { lt: cutoff } },
        });
        await tx.memberEvent.deleteMany({
          where: { accountId: opts.accountId, ts: { lt: cutoff } },
        });
        await tx.chipEvent.deleteMany({
          where: { accountId: opts.accountId, ts: { lt: cutoff } },
        });
      },
      prisma,
    );
  };
  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] scheduler-gc`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} };
}

// ───────────────────────────────────────────────────────────────────────────
// startOrchestration — brings up ALL the loops with 1 root AbortSignal + 1
// shared Queue + 1 SsePublisher. BOOT ORDER (deps ↓):
//   1. feedback (onTerminal)  2. reaper  3. supervisor.
// (No relay/release loops — the job is born claimable; the GCRA gate is in-claim.)
// Shutdown in reverse order.
// ───────────────────────────────────────────────────────────────────────────
export async function startOrchestration(opts: {
  signal: AbortSignal;
  publisher?: SsePublisher;
  accountId?: string;
}): Promise<{ stop: () => Promise<void>; queue: Queue }> {
  const accountId = opts.accountId ?? DEFAULT_ACCOUNT;
  const publisher = opts.publisher ?? PUBLISHER_NOOP;
  const signal = opts.signal;

  const account = await prisma.account.findUnique({ where: { id: accountId } });
  const accountTz = account?.timezone ?? "America/Sao_Paulo";
  const keys = keyProviderFromEnv();

  // ONE Queue for all (onTerminal in-memory per instance: the chip ack and the
  // blast feedback MUST share the same instance).
  const queue = createQueue({ db: prisma });

  // SUPERVISOR first: the schedulers (ramp/reset) and the reaction adapter (A6)
  // depend on its `registry` to reach a live chip. The internal loop only starts
  // bringing chips up asynchronously, so creating it here is safe.
  const sup = startChipsSupervisor({
    accountId,
    accountTz,
    keys,
    intervalMs: 2_500,
    signal,
    publisher,
    queue,
  });

  // C11/C12 — PUBLISHES the live handles (real Queue + chips registry) for the
  // api edge to reach in the all-in-one (revert: cancel pending + revoke sent).
  publishRuntimeControls(accountId, queue, sup.registry);

  // A6 — shared REACTION adapter: linkStatusId → (messageId,key,entry jid) →
  // react ✅/⚠️/❌ via the transport of ANY live chip in the entry group (they
  // all see the same group). Best-effort: never propagates a throw.
  const applyReaction = (linkStatusId: string, reaction: FinalReaction): void => {
    void applyFinalReaction(accountId, sup.registry, linkStatusId, reaction).catch((e) =>
      console.error(`[${APP_NAME}] apply-reaction ${linkStatusId}`, e),
    );
  };

  // 1. BLAST FEEDBACK — registers onTerminal BEFORE any send. (The producer writes
  //    jobs born pending + claimable — no outbox/relay; the job IS the queue.)
  const stopFeedback = startBlastFeedback({ accountId, publisher, queue });

  // 2b. CAMPAIGN FEEDBACK — SAME Queue/onTerminal, filters source=campaign: closes
  //     reserva_cooldown (definitive|released) + aggregates the campanha_link_status
  //     (✅ only when ALL deliver, ⚠️ partial, ❌ none) and applies the final
  //     reaction in the entry group (A6).
  const stopCampaignFeedback = startCampaignFeedback({ accountId, queue, applyReaction });

  // 3. REAPER (sole failover) — re-pools expired-lease jobs / closes uncertain ones
  //    + sweeps coverage (no_coverage → group_discovered; A5 wired inside reaper.tick).
  const reaper = startReaper({ accountId, accountTz, intervalMs: 5_000, signal, queue });

  // (The per-campaign interval is now the GCRA gate inside queue.reserveNext — no
  //  release loop. The gate advances next_allowed_at when a round opens.)

  // 5. RAMP (C5/A7) — advances the warmup curve + recomputes limit/cadence.
  const stopRamp = startWarmupRamp({
    accountId,
    accountTz,
    intervalMs: 60_000,
    signal,
    chipsRegistry: sup.registry,
  });

  // 6. DAILY RESET (C6/A7) — creates the balance row at the day rollover + cadence.
  const stopReset = startDailyReset({
    accountId,
    accountTz,
    intervalMs: 60_000,
    signal,
    chipsRegistry: sup.registry,
  });

  // 7. SHOPEE HEALTH-CHECK (C8) — periodic probe of the account's keys (~6h).
  const stopHealthShopee = startShopeeHealthCheck({
    accountId,
    intervalMs: 6 * 60 * 60 * 1000,
    signal,
  });

  // 8. COMMISSION SCHEDULER (C9) — pulls report + reconciles (~30min).
  const stopCommission = startCommissionScheduler({
    accountId,
    intervalMs: 30 * 60 * 1000,
    signal,
  });

  // 9. INVITE-CACHE SCHEDULER (C14a) — populates grupo_invite_cache + members via
  //    a live admin chip and reconciles the links' estimated space (~5min; the real
  //    debounce is per-group via TTL). Depends on the supervisor's live registry.
  const stopInviteCache = startInviteCacheScheduler({
    accountId,
    intervalMs: 5 * 60 * 1000,
    signal,
    chipsRegistry: sup.registry,
  });

  // GC — 30d rolling window of metric events (LGPD + scale). Runs at boot and
  // every 6h.
  const stopGc = startGcScheduler({
    accountId,
    intervalMs: 6 * 60 * 60 * 1000,
    signal,
  });

  console.log(`[${APP_NAME}] orchestration started (account=${accountId}, tz=${accountTz})`);

  return {
    queue,
    stop: async () => {
      // reverse boot order.
      clearRuntimeControls(accountId); // C11 — live handles leave the registry.
      await sup.stop();
      stopGc.stop();
      stopInviteCache.stop();
      stopCommission.stop();
      stopHealthShopee.stop();
      stopReset.stop();
      stopRamp.stop();
      reaper.stop();
      stopCampaignFeedback();
      stopFeedback();
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// A6 — applies the FINAL reaction (✅/⚠️/❌) to the entry-group message that
// originated a link-status. Resolves the entry messageId+key+jid from
// campanha_link_status + account/sourceConfig; reacts via the transport of ANY
// live chip (they all see the same entry group). Best-effort.
// ───────────────────────────────────────────────────────────────────────────
async function applyFinalReaction(
  accountId: string,
  registry: ChipsRegistry,
  linkStatusId: string,
  reaction: FinalReaction,
): Promise<void> {
  const cls = await prisma.campaignLinkStatus.findUnique({
    where: { id: linkStatusId },
    select: {
      messageId: true,
      key: true,
      reactorChipId: true,
      campaign: { select: { entryGroupJid: true } },
    },
  });
  if (!cls) return;

  // entry-group jid: the campaign's own entry group (inline on the campaign now).
  const entryJid = cls.campaign.entryGroupJid ?? undefined;
  if (!entryJid) return; // no known entry group → nothing to react to.

  // The FINAL react MUST go out through the SAME chip that applied the ⌛ (recorded
  // on the link-status at ingestion): on WhatsApp each account owns its OWN reaction,
  // so only that chip can transition its ⌛→✅/⚠️/❌. If that chip went offline between
  // the ⌛ and now, fall back to any live chip — a fresh react beside the orphaned ⌛
  // (unavoidable: no account can edit another account's reaction).
  const all = registry.all();
  const live = all.find((c) => c.chipId === cls.reactorChipId) ?? all[0];
  if (!live) return; // no live chip to react now.

  await live.handle.transport.react(
    entryJid as Jid,
    cls.messageId as MessageId,
    EMOJI[reaction],
    cls.key, // full raw key (exact fromMe+participant for the web)
  );
}

// ───────────────────────────────────────────────────────────────────────────
// STANDALONE dev entrypoint — brings up only the loops (no api/local SSE; no-op
// publisher). The all-in-one (api + loops, shared SseBus) lives in
// apps/api/src/dev.ts. In prod this entry is the singleton worker (// WIRE-PROD:
// publisher = a shared pub/sub adapter).
// ───────────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  // Last-resort process guards: a stray rejection/exception must be VISIBLE, never
  // a silent process death that takes the loops down with it. Log-only — no exit
  // (the only exit convention here is the signal-driven graceful shutdown below).
  process.on("unhandledRejection", (reason) => {
    console.error(`[${APP_NAME}] unhandledRejection`, reason);
  });
  process.on("uncaughtException", (err) => {
    console.error(`[${APP_NAME}] uncaughtException`, err);
  });

  const ac = new AbortController();
  const orq = await startOrchestration({ signal: ac.signal });

  const shutdown = async (): Promise<void> => {
    ac.abort();
    await orq.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`[${APP_NAME}] bootstrap failure`, e);
    process.exit(1);
  });
}
