// BaileysTransport — REAL implementation on top of @whiskeysockets/baileys.
//
// Fulfills the Transport interface (@divulga/contracts) by speaking the real
// WhatsApp-Web protocol. REAL-ONLY: it is the ONLY implementation of Transport.
// DUMB transport per number (1 chip = 1 number = 1
// socket): delivers raw mechanisms and zero domain. All the anti-ban hygiene,
// the bucketed close classification, the filtered edge ingestion and the
// durable echo-guard come from integracao-zap.md.
//
// E2E BOUNDARY: anything only confirmable against real WhatsApp (per-member
// receipt coverage, the exact IUserReceipt timestamps, device_removed as
// 401, the group upsert content reaching the handler) is marked
// // VALIDAR-E2E — but the CODE is real, not a stub.

import {
  // `makeWASocket` is imported NAMED (not default): the default export of
  // Baileys' .d.ts resolves to `typeof import(...)` under NodeNext and loses the
  // call signature — the barrel also exposes it as named.
  makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  initAuthCreds,
  BufferJSON,
  Browsers,
  jidNormalizedUser,
  isJidGroup,
  areJidsSameUser,
  prepareWAMessageMedia,
  proto,
} from "baileys";
import type {
  WASocket,
  AuthenticationState,
  AuthenticationCreds,
  WAMessageKey,
  WAMessage,
  ConnectionState,
  WAVersion,
  BaileysEventMap,
  MessageUpsertType,
  SignalKeyStore,
  SignalDataSet,
  WAUrlInfo,
  WAMediaUploadFunction,
} from "baileys";

import type {
  Transport,
  TransportConfig,
  AuthStore,
  QrEvent,
  PairingCodeEvent,
  OpenEvent,
  LoggedOutEvent,
  GroupsEvent,
  DiscoveredGroup,
  GroupLeftEvent,
  MembersDeltaEvent,
  InboundEvent,
  ReceiptsEvent,
  Receipt,
  SendAck,
  SendContent,
  SendErrorResult,
  SendError,
  DisconnectClass,
  Unsubscribe,
  Jid,
  MessageId,
  ChipId,
  GroupReaderTransport,
  GroupMetadata,
  GroupReadError,
  GroupReadErrorResult,
} from "@divulga/contracts";

import type { EchoGuard } from "./echo-guard.js";

// ═══════════════════════════════════════════════════════════════════════════
// Anti-ban and resilience CONSTANTS (integracao-zap.md §Sessão/§Resiliência).
// ═══════════════════════════════════════════════════════════════════════════

/**
 * PINNED WA-Web version (known-good constant). The fallback when the boot-time
 * `fetchLatestBaileysVersion` fails — NEVER the lib's built-in fallback
 * silently. Override via env `WA_VERSION="2,3000,0"`. (§Sessão "Versão pinada")
 * An upgrade is a reviewed change (no caret in the manifest), not an install side effect.
 */
const WA_VERSION_PINNED: WAVersion = [2, 3000, 1023223821];

/** Ingestion anti-replay age limit: drops a msg > 90s old per the host clock. */
const ANTI_REPLAY_MAX_AGE_MS = 90_000;
/** Tolerated skew: accepts a timestamp up to a few seconds in the future (fast clock). */
const ANTI_REPLAY_SKEW_FUTURE_MS = 5_000;
/** TTL of the per-connection `seen` (level-1 dedup): ≥ the worker's dedupe window. */
const SEEN_TTL_MS = 10 * 60_000;
/** Transient exponential backoff — cap. */
const BACKOFF_CAP_MS = 60_000;
const BACKOFF_BASE_MS = 1_000;
/** Socket must stay open this long to RESET the backoff (not on every `open`). */
const STABLE_MS = 30_000;
/** Cap of consecutive reconnects before PARKING the chip. */
const MAX_RECONNECTS = 8;
/** Post-440 reconnect (connectionReplaced): at most 1×. */
const MAX_RECONNECTS_REPLACED = 1;
/** Socket keep-alive (ms). */
const KEEP_ALIVE_MS = 30_000;
/** Per-send wire timeout: a sendMessage that never settles must not stall the chip loop. */
const SEND_TIMEOUT_MS = 30_000;

// ═══════════════════════════════════════════════════════════════════════════
// PINNED VERSION — fetched AT MOST 1× at process boot, with a timeout and
// cache. Never a live per-socket fetch inside connect() (it would block the
// reconnect storm of N numbers on a remote endpoint, and swap the version out
// from under you between reconnects). Failed → pinned constant + ALERT (not silence).
// ═══════════════════════════════════════════════════════════════════════════

let versionCache: Promise<WAVersion> | null = null;

function versionFromEnv(): WAVersion | null {
  const raw = process.env.WA_VERSION;
  if (!raw) return null;
  const parts = raw.split(",").map((s) => Number.parseInt(s.trim(), 10));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return [parts[0]!, parts[1]!, parts[2]!];
  }
  return null;
}

/** Resolves the WA-Web version 1× per process. Env > fetch (timeout) > pinned constant. */
function resolveWAVersion(): Promise<WAVersion> {
  if (versionCache) return versionCache;
  versionCache = (async (): Promise<WAVersion> => {
    const envV = versionFromEnv();
    if (envV) return envV;
    try {
      const fetchP = fetchLatestBaileysVersion();
      const timeoutP = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("fetchLatestBaileysVersion timeout")), 5_000),
      );
      const { version } = await Promise.race([fetchP, timeoutP]);
      return version;
    } catch (e) {
      // NEVER accepts the built-in fallback silently: logs/alerts and falls back to the pinned version.
      console.warn(
        `[baileys] fetchLatestBaileysVersion failed; using pinned version ${WA_VERSION_PINNED.join(".")}`,
        e,
      );
      return WA_VERSION_PINNED;
    }
  })();
  return versionCache;
}

// Silent logger — no noise. §Sessão "logger silent". Baileys' `ILogger` is
// NOT re-exported by the barrel, so we replicate its shape structurally
// (level/child/trace/debug/info/warn/error); the recursive `child` returns itself.
interface LoggerLike {
  level: string;
  child(obj: Record<string, unknown>): LoggerLike;
  trace(...a: unknown[]): void;
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
}
const silentLogger: LoggerLike = {
  level: "silent",
  child: () => silentLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Normalizes a proto timestamp (number | Long | null) to a number of seconds. */
function longToNumber(v: number | { toString(): string } | null | undefined): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "number") return v;
  const n = Number(v.toString());
  return Number.isFinite(n) ? n : 0;
}

/**
 * Extracts the 1st http(s) URL from the text (the post's product/redirect link)
 * for the native preview's `canonical-url`. No link → undefined (plain text).
 * Pure function, no I/O — the transport stays dumb.
 */
export function firstLink(text: string): string | undefined {
  const m = text.match(/https?:\/\/[^\s]+/);
  return m ? m[0] : undefined;
}

/** Native preview card (manual WAUrlInfo). */
export interface WACardContent {
  text: string;
  linkPreview?:
    | {
        "canonical-url": string;
        "matched-text": string;
        title: string;
        description: string;
        // jpegThumbnail (Buffer) from Baileys' WAUrlInfo, when the assembly/worker
        // already resolved the thumb. The transport only FORWARDS the ready Buffer — no I/O.
        jpegThumbnail?: Buffer;
      }
    // Large HERO: the full WAUrlInfo (with `highQualityThumbnail` = the
    // imageMessage of the uploaded FULL image). Built ASYNCHRONOUSLY at send
    // time (upload), not in buildCardContent. (see buildHeroCard)
    | WAUrlInfo;
}

/**
 * Builds the CARD content (PURE): text + the link's NATIVE PREVIEW (WhatsApp link
 * preview). No image compositor (owner's decision: native preview, not hero).
 * Honors the preview controls (title/description/image ON/OFF) per what the
 * assembly populated in `content.preview` (absent field = control off).
 *
 * `jpegThumbnail` requires a Buffer; `preview.image` here is an OPAQUE URL/ref
 * (post.ts §previa.imagem). The transport is DUMB — it does NOT do network I/O to
 * download the image (anti-SSRF + anti-ban live in the assembly). Once the
 * assembly starts persisting the thumbnail ALREADY as Buffer/base64, wire up
 * `jpegThumbnail` here. For now, native preview by metadata (title/description +
 * canonical-url).
 *
 * // VALIDAR-E2E: the exact WAUrlInfo shape accepted by Baileys (canonical-url/
 * // matched-text/title/description) and whether jpegThumbnail requires a Buffer.
 */
export function buildCardContent(content: SendContent): WACardContent {
  const text = content.text;
  const preview = content.preview;
  const url = firstLink(text);

  // No preview configured OR no link in the text → plain text (WhatsApp may still
  // unfurl the link on its own; we don't force a card; generateHighQualityLinkPreview
  // stays OFF for anti-ban, see the sendMessage options).
  if (!url || !preview || (!preview.title && !preview.description && !preview.image)) {
    return { text };
  }

  // thumbnailJpeg arrives ALREADY ready (the worker composed it before sending).
  // Baileys' WAUrlInfo accepts `jpegThumbnail: Buffer`; only attach if present —
  // the transport stays dumb (no network I/O to download the image here).
  const thumb = preview.thumbnailJpeg;
  return {
    text,
    linkPreview: {
      "canonical-url": url,
      "matched-text": url,
      title: preview.title ?? "",
      description: preview.description ?? "",
      ...(thumb ? { jpegThumbnail: Buffer.from(thumb) } : {}),
    },
  };
}

/**
 * Builds the card with the LARGE HERO (replicates the divulgador's buildHeroLinkPreview).
 * ASYNCHRONOUS because it UPLOADS the FULL image (`preview.hero.image`) via
 * `waUploadToServer`: the `highQualityThumbnail` (the imageMessage of the uploaded
 * full image, with width/height) is what triggers WhatsApp's large hero. The
 * `matched-text` (the link) already appears in the message body (the text has the link).
 *
 * Returns `null` when there is NO hero (no link / no preview / no preview.hero) —
 * the caller falls back to the synchronous path (buildCardContent, jpegThumbnail/nothing).
 */
export async function buildHeroCard(
  content: SendContent,
  upload: WAMediaUploadFunction,
): Promise<WACardContent | null> {
  const text = content.text;
  const preview = content.preview;
  const url = firstLink(text);
  const hero = preview?.hero;
  if (!url || !preview || !hero) return null;

  // Upload of the FULL image → imageMessage (mediaTypeOverride "thumbnail-link"),
  // EXACTLY like buildHeroLinkPreview. width/height come from the worker (sharp.metadata).
  const prepared = await prepareWAMessageMedia(
    { image: Buffer.from(hero.image), jpegThumbnail: Buffer.from(hero.thumb) } as never,
    { upload, mediaTypeOverride: "thumbnail-link" } as never,
  );
  const img = prepared.imageMessage;
  if (!img) return null;
  img.width = hero.width;
  img.height = hero.height;

  const linkPreview: WAUrlInfo = {
    "canonical-url": url,
    "matched-text": url,
    // title=" " (space) hides the text bar (pure hero); with a title it shows the name.
    title: preview.title ?? " ",
    ...(preview.description ? { description: preview.description } : {}),
    jpegThumbnail: Buffer.from(hero.thumb),
    highQualityThumbnail: img,
  };
  return { text, linkPreview };
}

// ── GROUP READS (A17) — PURE core, testable without a socket. ────────────────

/** Minimal participant (subset of GroupParticipant) to derive amAdmin. */
export interface AdminParticipant {
  id: string;
  admin?: "admin" | "superadmin" | null;
}

/**
 * amAdmin = THIS number (`myId`) is in the participants as admin/superadmin.
 * Robust (does not depend on a persisted flag). `null`/absent myId → false (no
 * way to match). // WIRE-PROD: revalidate the `admin` shape on Baileys' pinned version.
 */
export function deriveAmAdmin(
  participants: AdminParticipant[],
  myId: string | undefined,
  sameUser: (a: string, b: string) => boolean,
): boolean {
  if (!myId) return false;
  const me = participants.find((p) => sameUser(p.id, myId));
  return me?.admin === "admin" || me?.admin === "superadmin";
}

/**
 * Classifies the groupInviteCode failure: not-authorized/forbidden/admin → NotAdmin
 * (this chip won't do); everything else → ReadFailed. // WIRE-PROD: confirm the
 * exact not-authorized string on the pinned version.
 */
export function classifyInviteError(msg: string): GroupReadError {
  return /not.*authoriz|forbidden|403|admin/i.test(msg) ? "NotAdmin" : "ReadFailed";
}

// ═══════════════════════════════════════════════════════════════════════════
// TtlSet — in-memory set with per-entry expiry (the per-connection `seen`).
// ═══════════════════════════════════════════════════════════════════════════
class TtlSet {
  private readonly map = new Map<string, number>();
  constructor(private readonly ttlMs: number) {}

  /** Adds with expiry `now+ttl`. Returns false if it was already present (alive). */
  add(key: string): boolean {
    const now = Date.now();
    const exp = this.map.get(key);
    if (exp !== undefined && exp > now) return false;
    this.map.set(key, now + this.ttlMs);
    this.sweep(now);
    return true;
  }

  private sweep(now: number): void {
    for (const [k, exp] of this.map) {
      if (exp <= now) this.map.delete(k);
    }
  }

  cleanup(): void {
    this.map.clear();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// AUTH STATE — reconstructs Baileys' `{creds, keys}` from the opaque blob
// returned by the AuthStore (AES-256-GCM crypto + PG live OUTSIDE the transport).
//
// The AuthStore hands over/receives the `{creds, keys}` blob ALREADY serialized
// by BufferJSON (Buffers preserved — see @divulga/crypto buffer-json). Here we
// assemble the `AuthenticationState` that makeWASocket expects:
//  - creds: AuthenticationCreds (fresh = initAuthCreds() at pairing)
//  - keys : SignalKeyStore over the persisted map, accelerated by
//           makeCacheableSignalKeyStore (Signal hot-path).
// `saveCreds` is called on `creds.update`; every key mutation also persists.
// ═══════════════════════════════════════════════════════════════════════════

interface AuthBlob {
  creds: AuthenticationCreds;
  keys: Record<string, Record<string, unknown>>;
}

/**
 * Builds the AuthenticationState + the `saveCreds` from what the AuthStore
 * loaded. Re-serializes via BufferJSON on each persist (the blob the AuthStore
 * encrypts is the same format Baileys produces — safe Buffer round-trip).
 */
async function buildAuthState(authStore: AuthStore): Promise<{
  state: AuthenticationState;
  save: () => Promise<void>;
}> {
  const loaded = (await authStore.loadAuth()) as AuthBlob | null;

  // BufferJSON round-trip: ensures the Signal keys' Buffers reach the key store
  // as Buffer (and not as an index object), regardless of how the AuthStore
  // serialized the blob.
  const creds: AuthenticationCreds = loaded?.creds
    ? JSON.parse(JSON.stringify(loaded.creds, BufferJSON.replacer), BufferJSON.reviver)
    : initAuthCreds();

  const keysData: Record<string, Record<string, unknown>> = loaded?.keys
    ? JSON.parse(JSON.stringify(loaded.keys, BufferJSON.replacer), BufferJSON.reviver)
    : {};

  const persistBlob = async (): Promise<void> => {
    // Re-serializes to the same BufferJSON format and hands the opaque blob to the
    // AuthStore (which encrypts with AES-256-GCM + key_id and writes). The transport ignores the crypto.
    const blob: AuthBlob = JSON.parse(
      JSON.stringify({ creds, keys: keysData }, BufferJSON.replacer),
      BufferJSON.reviver,
    );
    await authStore.saveAuth(blob);
  };

  // RAW key store over the persisted map. Typed with `unknown` internally
  // (indexing `SignalDataTypeMap` by union doesn't narrow under strict mode) and
  // exposed as SignalKeyStore at the boundary — makeCacheableSignalKeyStore
  // accelerates it (Signal hot-path cache). Same shape as the lib's auth-utils.
  // Built without annotation and CAST to SignalKeyStore at the boundary: the
  // store's generic get<T>(type,ids) indexes SignalDataTypeMap by union and
  // doesn't narrow under strict mode — the impl carries `unknown` internally
  // (identical to the lib's own useMultiFileAuthState). The Signal hot-path cache
  // is applied by makeCacheableSignalKeyStore on top.
  const rawKeyStore = {
    get: async (type: string, ids: string[]): Promise<Record<string, unknown>> => {
      const bucket = keysData[type] ?? {};
      const out: Record<string, unknown> = {};
      for (const id of ids) {
        let val = bucket[id];
        if (type === "app-state-sync-key" && val) {
          val = proto.Message.AppStateSyncKeyData.fromObject(
            val as Record<string, unknown>,
          );
        }
        if (val !== undefined) out[id] = val;
      }
      return out;
    },
    set: async (data: SignalDataSet): Promise<void> => {
      for (const type of Object.keys(data)) {
        const entries = (data as Record<string, Record<string, unknown> | undefined>)[type];
        if (!entries) continue;
        const bucket = (keysData[type] ??= {});
        for (const id of Object.keys(entries)) {
          const v = entries[id];
          if (v === null || v === undefined) delete bucket[id];
          else bucket[id] = v;
        }
      }
      // Every key mutation persists the blob (Signal hot-path durability).
      await persistBlob();
    },
  } as unknown as SignalKeyStore;

  const state: AuthenticationState = {
    creds,
    keys: makeCacheableSignalKeyStore(rawKeyStore, silentLogger),
  };

  return { state, save: persistBlob };
}

// ═══════════════════════════════════════════════════════════════════════════
// BUCKETED CLOSE CLASSIFICATION (integracao-zap.md §Resiliência & ban).
//   terminal    — loggedOut(401)/forbidden(403)/device_removed/conflict
//   replaced    — connectionReplaced(440): reconnect at most 1×
//   restart     — restartRequired(515): reconnect now
//   transient   — 408/428/503; badSession(500)=re-auth: exp backoff + jitter
// ═══════════════════════════════════════════════════════════════════════════
function classifyClose(statusCode: number | undefined): DisconnectClass {
  switch (statusCode) {
    case DisconnectReason.loggedOut: // 401
    case DisconnectReason.forbidden: // 403
    case 401: // device_removed/conflict as stream:error 401 // VALIDAR-E2E
      return "terminal";
    case DisconnectReason.connectionReplaced: // 440
      return "replaced";
    case DisconnectReason.restartRequired: // 515
      return "restart";
    case DisconnectReason.badSession: // 500 — re-auth, but reconnects (transient)
    case DisconnectReason.connectionClosed: // 428
    case DisconnectReason.connectionLost: // 408
    case DisconnectReason.timedOut: // 408
    case DisconnectReason.unavailableService: // 503
    default:
      return "transient";
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Hook registration (same mechanics as the Fake).
// ═══════════════════════════════════════════════════════════════════════════
type Hook<E> = (e: E) => void;
function register<E>(set: Set<Hook<E>>, cb: Hook<E>): Unsubscribe {
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

// ═══════════════════════════════════════════════════════════════════════════
export interface BaileysTransportDeps {
  authStore: AuthStore;
  config: TransportConfig;
  leaseGuard: () => Promise<boolean>;
  chip_id: ChipId;
  echoGuard: EchoGuard;
}

export class BaileysTransport implements Transport, GroupReaderTransport {
  readonly kind = "baileys" as const;

  private readonly qrHooks = new Set<Hook<QrEvent>>();
  private readonly pairingCodeHooks = new Set<Hook<PairingCodeEvent>>();
  private readonly openHooks = new Set<Hook<OpenEvent>>();
  private readonly loggedOutHooks = new Set<Hook<LoggedOutEvent>>();
  private readonly groupsHooks = new Set<Hook<GroupsEvent>>();
  private readonly groupsUpsertHooks = new Set<Hook<GroupsEvent>>();
  private readonly groupLeftHooks = new Set<Hook<GroupLeftEvent>>();
  private readonly membersDeltaHooks = new Set<Hook<MembersDeltaEvent>>();
  private readonly inboundHooks = new Set<Hook<InboundEvent>>();
  private readonly receiptsHooks = new Set<Hook<ReceiptsEvent>>();

  private readonly deps: BaileysTransportDeps;

  private sock: WASocket | null = null;
  private saveAuth: (() => Promise<void>) | null = null;
  /** Guards requestPairingCode to AT MOST once per socket (reset on openSocket). */
  private pairingCodeRequested = false;

  /** Socket state: only `send` when open. */
  private open = false;
  /** Classified terminal → stops accepting saveAuth and never reconnects. */
  private endedTerminal = false;
  /** destroy() requested — stops the reconnect loop. */
  private stopped = false;

  /** Per-connection level-1 dedup (gone on reconnect). */
  private seen = new TtlSet(SEEN_TTL_MS);

  /** Backoff/reconnect. */
  private consecutiveReconnects = 0;
  private replacedReconnects = 0;
  private openSince = 0;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: BaileysTransportDeps) {
    this.deps = deps;
  }

  // ── Hook registration ──────────────────────────────────────────────────────
  onQr(cb: Hook<QrEvent>): Unsubscribe {
    return register(this.qrHooks, cb);
  }
  onPairingCode(cb: Hook<PairingCodeEvent>): Unsubscribe {
    return register(this.pairingCodeHooks, cb);
  }
  onOpen(cb: Hook<OpenEvent>): Unsubscribe {
    return register(this.openHooks, cb);
  }
  onLoggedOut(cb: Hook<LoggedOutEvent>): Unsubscribe {
    return register(this.loggedOutHooks, cb);
  }
  onGroups(cb: Hook<GroupsEvent>): Unsubscribe {
    return register(this.groupsHooks, cb);
  }
  onGroupsUpsert(cb: Hook<GroupsEvent>): Unsubscribe {
    return register(this.groupsUpsertHooks, cb);
  }
  onGroupLeft(cb: Hook<GroupLeftEvent>): Unsubscribe {
    return register(this.groupLeftHooks, cb);
  }
  onMembersDelta(cb: Hook<MembersDeltaEvent>): Unsubscribe {
    return register(this.membersDeltaHooks, cb);
  }
  onInbound(cb: Hook<InboundEvent>): Unsubscribe {
    return register(this.inboundHooks, cb);
  }
  onReceipts(cb: Hook<ReceiptsEvent>): Unsubscribe {
    return register(this.receiptsHooks, cb);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────
  async connect(): Promise<void> {
    // Socket life tied to the lease (single-owner per number): no lease, no
    // open — otherwise two sockets on the same creds fight (440 in a loop).
    if (!(await this.deps.leaseGuard())) return;
    if (this.stopped || this.endedTerminal) return;
    await this.openSocket();
  }

  private async openSocket(): Promise<void> {
    // The dead socket's listeners are removed BEFORE opening the new one (a stale
    // listener would fire against the new connection). §Resiliência.
    this.teardownSocket();

    const { state, save } = await buildAuthState(this.deps.authStore);
    this.saveAuth = save;
    this.pairingCodeRequested = false; // fresh socket → may request a new pairing code
    const version = await resolveWAVersion();

    // ── ANTI-BAN CONFIG, fixed per chip and immutable across reconnects. ─────
    // (integracao-zap.md §Sessão "Config anti-ban")
    const sock = makeWASocket({
      version, // pinned version, resolved 1× at boot
      // cacheable key store already applied in buildAuthState (Signal hot-path).
      auth: state,
      browser: Browsers.ubuntu("Chrome"), // stable Ubuntu/Chrome fingerprint
      markOnlineOnConnect: false, // doesn't go "online" (WA would stop notifying the owner)
      syncFullHistory: false, // doesn't pull full history
      shouldSyncHistoryMessage: () => false, // same, per message
      generateHighQualityLinkPreview: false, // no heavy preview
      keepAliveIntervalMs: KEEP_ALIVE_MS, // keep-alive
      retryRequestDelayMs: 1_000, // request retry
      logger: silentLogger,
    });
    this.sock = sock;

    // saveCreds on creds.update (and on every key mutation, via the key store above).
    sock.ev.on("creds.update", () => {
      if (this.endedTerminal) return; // terminal: stops accepting saveAuth
      void save();
    });

    this.mountHandlers(sock);
  }

  /**
   * Requests the pairing code ONCE on a fresh socket, if a phone is configured and
   * the socket isn't already registered. Emits onPairingCode on success. Best-effort:
   * any failure (no phone, already registered, WhatsApp refusal) just warns — the QR
   * stays the fallback and the socket is never crashed.
   */
  private async maybeRequestPairingCode(sock: WASocket): Promise<void> {
    const phone = this.deps.config.pairingPhone;
    if (!phone) return; // no known number → QR only
    if (this.pairingCodeRequested) return; // at most once per socket
    if (sock.authState.creds.registered) return; // already paired → no code
    this.pairingCodeRequested = true;
    try {
      const code = await sock.requestPairingCode(phone);
      this.emit(this.pairingCodeHooks, { code } satisfies PairingCodeEvent);
    } catch (err) {
      // QR remains the fallback — do NOT crash the socket.
      console.warn(
        `[baileys] requestPairingCode failed for chip ${this.deps.chip_id}:`,
        err,
      );
    }
  }

  private teardownSocket(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners("connection.update");
        this.sock.ev.removeAllListeners("creds.update");
        this.sock.ev.removeAllListeners("messages.upsert");
        this.sock.ev.removeAllListeners("messages.update");
        this.sock.ev.removeAllListeners("message-receipt.update");
        this.sock.ev.removeAllListeners("group-participants.update");
        this.sock.ev.removeAllListeners("groups.upsert");
      } catch {
        // best-effort
      }
      this.sock = null;
    }
    this.open = false;
  }

  async logout(): Promise<void> {
    // Logs out on the wire (discards the session) and marks terminal locally.
    try {
      await this.sock?.logout();
    } catch {
      // best-effort — may already be dead.
    }
    this.endedTerminal = true;
    this.teardownSocket();
  }

  async destroy(): Promise<void> {
    // Lease loss → IMMEDIATE stop (closes the socket), without waiting for the next tick.
    this.stopped = true;
    try {
      this.sock?.end(undefined);
    } catch {
      // best-effort
    }
    this.teardownSocket();
    this.seen.cleanup();
  }

  // ── HANDLERS for the socket events ──────────────────────────────────────────
  private mountHandlers(sock: WASocket): void {
    sock.ev.on("connection.update", (u) => {
      void this.onConnectionUpdate(u);
    });
    sock.ev.on("messages.upsert", (m) => {
      this.onMessagesUpsert(m);
    });
    // Receipts arrive via message-receipt.update (per-participant in a group) and,
    // as redundancy, via messages.update (aggregate status). §Receipts.
    sock.ev.on("message-receipt.update", (atts) => {
      this.onReceiptUpdate(atts);
    });
    sock.ev.on("messages.update", (ups) => {
      this.onMessagesUpdate(ups);
    });
    // group-participants.update — PUSH (zero query). Group member variation,
    // and (action="remove" with our own jid) THIS chip leaving a group.
    sock.ev.on("group-participants.update", (u) => {
      this.onMembersUpdate(u);
    });
    // groups.upsert — PUSH: THIS chip JOINED a new group (real-time). Each meta
    // is a single-group snapshot, reconciled WITHOUT the reaper downstream.
    sock.ev.on("groups.upsert", (metas) => {
      this.handleGroupsUpsert(metas);
    });
  }

  // groups.upsert → INCREMENTAL discovery of newly-joined groups. Maps each
  // GroupMetadata → a GroupsEvent element, mirroring readParticipatingGroups /
  // readOneGroup exactly, then emits. Downstream reconciles per-group (NO reaper):
  // a full reconcile of this partial set would mass-reap the chip's other groups.
  private handleGroupsUpsert(metas: BaileysEventMap["groups.upsert"]): void {
    // DEFENSIVE: Baileys' buffered initial-sync can hand this callback a NON-array
    // payload — `metas.map` then threw (TypeError: metas.map is not a function) and
    // crashed the chip BOOT in a loop, so the chip never stabilized and inbound
    // links stopped dispatching. A real-time listener must NEVER crash the boot;
    // skip anything that isn't an array (discoverGroups / Sincronizar is the
    // guaranteed catch). The warn captures the real shape so we can map it properly.
    if (!Array.isArray(metas)) {
      console.warn(
        `[baileys] groups.upsert non-array payload (${typeof metas}) — skipped`,
      );
      return;
    }
    const mapped: GroupsEvent = metas.map((meta) => {
      const participants = Array.isArray(meta.participants)
        ? meta.participants.map((p) => jidNormalizedUser(p.id))
        : [];
      return {
        jid: meta.id as DiscoveredGroup["jid"],
        subject: meta.subject ?? "",
        members: participants.length,
        participants,
      };
    });
    if (mapped.length === 0) return;
    this.emit(this.groupsUpsertHooks, mapped);
  }

  // Member join/leave → delta +N/-N. promote/demote/modify don't change the count.
  // Does NOT carry the absolute total (only the delta) — the absolute comes from discovery/reconcile.
  private onMembersUpdate(u: {
    id: string;
    author?: string;
    participants: string[];
    action?: string;
  }): void {
    // THIS chip was removed from the group → emit onGroupLeft and STOP (don't
    // also emit a member delta for our own leave). BEST-EFFORT: WhatsApp may
    // address us by LID vs phone-jid, so this self-match can miss; the reconcile
    // on Sincronizar/reconnect is the guaranteed catch.
    if (u.action === "remove") {
      const self = this.sock?.user?.id
        ? jidNormalizedUser(this.sock.user.id)
        : null;
      if (self && u.participants.map((p) => jidNormalizedUser(p)).includes(self)) {
        this.emit(this.groupLeftHooks, { jid: u.id as GroupLeftEvent["jid"] });
        return;
      }
    }
    const n = Array.isArray(u.participants) ? u.participants.length : 0;
    const delta = u.action === "add" ? n : u.action === "remove" ? -n : 0;
    if (delta === 0) return;
    this.emit(this.membersDeltaHooks, {
      jid: u.id as MembersDeltaEvent["jid"],
      author: u.author ?? "",
      participants: u.participants.map((p) => jidNormalizedUser(p)),
      delta,
    } satisfies MembersDeltaEvent);
  }

  // connection.update → onQr / onOpen / onLoggedOut + reconnect buckets.
  private async onConnectionUpdate(u: Partial<ConnectionState>): Promise<void> {
    const { connection, lastDisconnect, qr } = u;

    // Raw QR for the front to render (fresh pairing).
    if (qr) {
      this.emit(this.qrHooks, { qr } satisfies QrEvent);
      // Pairing code (alternative to the QR): request it HERE, not right after
      // makeWASocket — the `qr` event is the signal that the socket is connected
      // and waiting to pair (calling it earlier fails with "Connection Closed").
      // Guarded to fire ONCE per socket; the QR stays as the parallel option.
      if (this.sock) void this.maybeRequestPairingCode(this.sock);
    }

    if (connection === "open") {
      this.open = true;
      this.replacedReconnects = 0;
      this.openSince = Date.now();
      // Backoff only resets after STABLE_MS of open socket — not on every `open`
      // (otherwise a connect→sync→drop loop hammers reconnects). §Resiliência.
      if (this.stableTimer) clearTimeout(this.stableTimer);
      this.stableTimer = setTimeout(() => {
        this.consecutiveReconnects = 0;
      }, STABLE_MS);

      // onOpen with the phone from me.id (normalized, no device suffix).
      const meId = this.sock?.user?.id;
      const phone = meId ? jidNormalizedUser(meId).split("@")[0] ?? meId : "";
      this.emit(this.openHooks, { phone } satisfies OpenEvent);

      // Discovery on open — membership snapshot {jid, subject}[].
      void this.discoverGroups();
      return;
    }

    if (connection === "close") {
      this.open = false;
      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })
        ?.output?.statusCode;
      const klass = classifyClose(statusCode);
      await this.handleClose(klass, statusCode, lastDisconnect?.error?.message);
    }
  }

  private async handleClose(
    klass: DisconnectClass,
    statusCode: number | undefined,
    reason: string | undefined,
  ): Promise<void> {
    if (this.stopped) return; // destroy() in progress — doesn't reconnect.

    // ── TERMINAL ──────────────────────────────────────────────────────────────
    // 401/403/device_removed: does NOT reconnect (reconnecting a banned account
    // accelerates the ban). Stops accepting saveAuth, closes, removes listeners and
    // ONLY THEN the consumer discards the cred (serialized — no in-flight saveAuth rewrites).
    if (klass === "terminal") {
      this.endedTerminal = true;
      this.teardownSocket();
      this.emit(this.loggedOutHooks, {
        klass,
        status_code: statusCode,
        reason,
      } satisfies LoggedOutEvent);
      return;
    }

    // Consecutive-reconnect cap → PARKS the chip and alerts (doesn't keep
    // hitting the cap forever). Reuses the loggedOut channel (session state).
    if (this.consecutiveReconnects >= MAX_RECONNECTS) {
      console.warn(`[baileys] chip ${this.deps.chip_id} parked: reconnect cap reached`);
      this.teardownSocket();
      this.emit(this.loggedOutHooks, {
        klass: "transient",
        status_code: statusCode,
        reason: "teto_reconexoes_estacionado",
      } satisfies LoggedOutEvent);
      return;
    }

    // ── REPLACED (440) ─────────────────────────────────────────────────────────
    // Reconnects AT MOST 1×; in a loop it's an orchestration bug (resolved at the
    // lease) and becomes an ALARM, not an eternal reconnect.
    if (klass === "replaced") {
      if (this.replacedReconnects >= MAX_RECONNECTS_REPLACED) {
        console.warn(`[baileys] chip ${this.deps.chip_id} 440 in a loop — ALARM (lease)`);
        this.teardownSocket();
        this.emit(this.loggedOutHooks, {
          klass: "replaced",
          status_code: statusCode,
          reason: "connectionReplaced_loop",
        } satisfies LoggedOutEvent);
        return;
      }
      this.replacedReconnects += 1;
      await this.reconnectIfOwner(0);
      return;
    }

    // ── RESTART (515) ───────────────────────────────────────────────────────────
    // restartRequired post-pairing: reconnects NOW (normal handshake), no backoff.
    if (klass === "restart") {
      await this.reconnectIfOwner(0);
      return;
    }

    // ── TRANSIENT ───────────────────────────────────────────────────────────────
    // 408/428/503/500: exponential backoff (60s cap) + jitter.
    this.consecutiveReconnects += 1;
    const exp = Math.min(
      BACKOFF_CAP_MS,
      BACKOFF_BASE_MS * 2 ** (this.consecutiveReconnects - 1),
    );
    const jitter = Math.floor(Math.random() * Math.min(exp, 1_000));
    await this.reconnectIfOwner(exp + jitter);
  }

  /**
   * Reconnects after `delayMs`, but only if we STILL own the number (lease alive).
   * The "lease expired, socket still alive" window must be ~0: revalidates the
   * lease immediately before reopening.
   */
  private async reconnectIfOwner(delayMs: number): Promise<void> {
    if (delayMs > 0) {
      await new Promise<void>((r) => setTimeout(r, delayMs));
    }
    if (this.stopped || this.endedTerminal) return;
    if (!(await this.deps.leaseGuard())) {
      // Lost the lease → orphaned runner (socket closed), doesn't reopen.
      this.teardownSocket();
      return;
    }
    await this.openSocket();
  }

  // Discovery — groupFetchAllParticipating on open. §Discovery.
  private async discoverGroups(): Promise<void> {
    try {
      const groups = await this.readParticipatingGroups();
      this.emit(this.groupsHooks, groups satisfies GroupsEvent);
    } catch (e) {
      // Membership is a best-effort snapshot; a discovery failure doesn't drop the socket.
      // (readParticipatingGroups THROWS if the socket didn't respond → does NOT emit an
      // empty snapshot, otherwise the downstream reaper would zero out coverage by mistake.)
      console.warn(`[baileys] groupFetchAllParticipating failed (${this.deps.chip_id})`, e);
    }
  }

  // COMPLETE snapshot of the groups the chip participates in (1 call, with size).
  // Public for the "Refresh" button and the reconcile: the caller does a set-difference
  // against the database (absence here = the chip left the group). THROWS if the socket
  // didn't respond (null map) — so the caller NEVER treats failure as "0 groups".
  async readParticipatingGroups(): Promise<GroupsEvent> {
    const map = await this.sock?.groupFetchAllParticipating();
    if (!map) throw new Error("groupFetchAllParticipating: socket unavailable");
    return Object.values(map).map((g) => {
      // Normalizes the id (collapses the device suffix) BEFORE the hash, so the same
      // person doesn't become 2 hashes. (Does NOT resolve lid↔phone — see §multi-chip.)
      const participants = Array.isArray(g.participants)
        ? g.participants.map((p) => jidNormalizedUser(p.id))
        : [];
      return {
        jid: g.id as DiscoveredGroup["jid"],
        subject: g.subject ?? "",
        members: g.size ?? participants.length,
        participants,
      };
    });
  }

  // ── INGESTION — messages.upsert filtered in layers. §Ingestão. ───────────────
  private onMessagesUpsert(m: { messages: WAMessage[]; type: MessageUpsertType }): void {
    // Only type notify/append (history NEVER).
    if (m.type !== "notify" && m.type !== "append") return;

    const now = Date.now();
    for (const msg of m.messages) {
      void this.processInbound(msg, now);
    }
  }

  private async processInbound(msg: WAMessage, now: number): Promise<void> {
    const key = msg.key;
    const groupJid = key.remoteJid ?? undefined;
    // Group only (@g.us).
    if (!groupJid || !isJidGroup(groupJid)) return;

    const messageId = key.id;
    if (!messageId) return;

    // Requires text (extracts from conversation / extendedTextMessage).
    const text = this.extractText(msg);
    if (!text) return;

    // Anti-replay: drops without a timestamp or age >90s AGAINST THE HOST CLOCK
    // (not the sender's timestamp). Tolerates skew (up to a few s in the future). The
    // age-based drop is LOGGED, never silent.
    const tsSec = longToNumber(msg.messageTimestamp);
    if (!tsSec) {
      console.warn(`[baileys] inbound without timestamp dropped (${groupJid}/${messageId})`);
      return;
    }
    const ageMs = now - tsSec * 1000;
    if (ageMs > ANTI_REPLAY_MAX_AGE_MS) {
      console.warn(
        `[baileys] inbound replay dropped age=${ageMs}ms (${groupJid}/${messageId})`,
      );
      return;
    }
    if (ageMs < -ANTI_REPLAY_SKEW_FUTURE_MS) {
      console.warn(
        `[baileys] inbound in the future beyond skew dropped (${groupJid}/${messageId})`,
      );
      return;
    }

    // Echo-guard: skips ids WE sent (fromMe still fires — the connected number is
    // the same one that pastes the links; you can't ignore fromMe wholesale, only
    // the echo of OUR ids). Queries the DURABLE substrate (survives restart).
    if (key.fromMe) {
      const ours = await this.deps.echoGuard.isOurs(
        this.deps.chip_id,
        messageId as MessageId,
      );
      if (ours) return; // echo of our own outbound → drop
    }

    // Per-connection level-1 dedup: `seen` TtlSet (gone on reconnect/restart, doesn't
    // see other sockets). The durable cross-chip dedup lives DOWNSTREAM.
    if (!this.seen.add(`${groupJid} ${messageId}`)) return;

    this.emit(this.inboundHooks, {
      group_jid: groupJid as InboundEvent["group_jid"],
      message_id: messageId as unknown as InboundEvent["message_id"],
      text,
      key, // raw WAMessageKey (opaque here; used for react/revoke downstream)
    } satisfies InboundEvent);
  }

  private extractText(msg: WAMessage): string | null {
    const c = msg.message;
    if (!c) return null;
    if (typeof c.conversation === "string" && c.conversation) return c.conversation;
    const ext = c.extendedTextMessage?.text;
    if (typeof ext === "string" && ext) return ext;
    // A media caption also counts as group text.
    const cap =
      c.imageMessage?.caption ?? c.videoMessage?.caption ?? c.documentMessage?.caption;
    if (typeof cap === "string" && cap) return cap;
    return null;
  }

  // ── RECEIPTS — message-receipt.update per-participant in a group. §Receipts. ──
  // userJid is a LID (a stable per-person pseudonym, not the phone). Goes out RAW;
  // the transport does NOT compute rate or reach.
  private onReceiptUpdate(
    atts: BaileysEventMap["message-receipt.update"],
  ): void {
    const receipts: Receipt[] = [];
    for (const att of atts) {
      const messageId = att.key.id;
      if (!messageId) continue;
      const r = att.receipt;
      // // VALIDAR-E2E: the exact IUserReceipt fields (receiptTimestamp/
      // readTimestamp/playedTimestamp) were inferred from real usage, not validated
      // against the pinned version's proto.
      const userJid = r.userJid;
      if (!userJid) continue;
      const delivered = longToNumber(r.receiptTimestamp);
      const read = longToNumber(r.readTimestamp);
      receipts.push({
        message_id: messageId as unknown as Receipt["message_id"],
        user_jid: userJid, // LID
        delivered_at: delivered ? new Date(delivered * 1000) : undefined,
        read_at: read ? new Date(read * 1000) : undefined,
      });
    }
    if (receipts.length > 0) {
      this.emit(this.receiptsHooks, receipts satisfies ReceiptsEvent);
    }
  }

  // messages.update — aggregate receipts via update.status (best-effort redundancy).
  private onMessagesUpdate(
    ups: BaileysEventMap["messages.update"],
  ): void {
    const receipts: Receipt[] = [];
    for (const u of ups) {
      const messageId = u.key.id;
      if (!messageId || !u.key.remoteJid || !isJidGroup(u.key.remoteJid)) continue;
      const status = u.update.status;
      // status DELIVERY_ACK(3)/READ(4) — aggregate signal, no per-member userJid.
      if (status === undefined) continue;
      const now = new Date();
      const READ = proto.WebMessageInfo.Status.READ;
      const DELIVERY = proto.WebMessageInfo.Status.DELIVERY_ACK;
      if (status === READ || status === DELIVERY) {
        receipts.push({
          message_id: messageId as unknown as Receipt["message_id"],
          // No per-member userJid on this channel; emits the aggregate with an
          // empty LID marked — attribution/interpretation is downstream. // VALIDAR-E2E
          user_jid: "",
          delivered_at: now,
          read_at: status === READ ? now : undefined,
        });
      }
    }
    if (receipts.length > 0) {
      this.emit(this.receiptsHooks, receipts satisfies ReceiptsEvent);
    }
  }

  // ── SEND (idempotent). §Envio. ───────────────────────────────────────────────
  async send(
    jid: Jid,
    content: SendContent,
    messageId: MessageId,
  ): Promise<SendAck> {
    // Socket unavailable → distinct SYNCHRONOUS error (NotConnected), no ack, no
    // consume, no internal enqueue. The delivery stays in the queue for retry.
    if (!this.open || !this.sock || this.endedTerminal) {
      throw this.error("NotConnected", "socket is not open");
    }

    // Durable echo-guard BEFORE the wire (NEVER after the ack): the fromMe inbound of
    // our own send can come back before the ack, and the guard must already have the id.
    // Idempotent by messageId (a resend reuses the same id).
    await this.deps.echoGuard.register(this.deps.chip_id, messageId);

    // Anti-ban jitter between sends — HONORED per the received config, never
    // invented. (jitter_min/max come from outside.)
    await this.applyJitter();

    const message = await this.buildWAContent(content);

    // Per-send timeout: a sendMessage that hangs (no resolve/reject) would stall
    // the chip's consumption loop forever. Race it against a timer — same pattern
    // as resolveWAVersion's fetch timeout. On timeout the rejection falls into the
    // catch below and surfaces as SendFailed → the runner retries on the SAME
    // messageId (WhatsApp dedupes). The timer is cleared on settle either way.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // DETERMINISTIC messageId as the message key on the wire → WhatsApp
      // deduplicates by messageId (resending the same job doesn't duplicate in the group).
      const sendP = this.sock.sendMessage(jid, message, {
        messageId: messageId as string,
      });
      const timeoutP = new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("sendMessage timeout")), SEND_TIMEOUT_MS);
      });
      const result = await Promise.race([sendP, timeoutP]);
      // Returns the raw ack ("accepted"). Idempotent by messageId — the transport
      // does NOT distinguish "deduplicated by WhatsApp" from "delivered now".
      void result;
      return {
        message_id: messageId as unknown as SendAck["message_id"],
        aceito_em: new Date(),
      };
    } catch (e) {
      // Send to a group the number left (after the snapshot): sendMessage fails
      // and we return the RAW error — we don't reconcile membership internally.
      const msg = e instanceof Error ? e.message : String(e);
      const error: SendError = /not.*participant|not.*in.*group|forbidden/i.test(msg)
        ? "NotParticipant"
        : "SendFailed";
      throw this.error(error, msg);
    } finally {
      // Clear the timeout timer on settle (success OR failure) so it can't fire
      // after the send resolved and never dangles.
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The sock's `waUploadToServer` — uploads media to the WhatsApp server. Used by
   * the HERO path (prepareWAMessageMedia of the full image). Throws if there is no
   * socket (`send` only reaches here with an open socket).
   */
  private get waUploadToServer(): WAMediaUploadFunction {
    if (!this.sock) throw this.error("NotConnected", "socket is not open (waUploadToServer)");
    return this.sock.waUploadToServer;
  }

  /**
   * Translates the SendContent (rendered post) to Baileys' AnyMessageContent.
   * ASYNCHRONOUS: the CARD path may upload the HERO before assembling the
   * linkPreview. Media and card-without-hero don't touch the network here.
   */
  private async buildWAContent(
    content: SendContent,
  ): Promise<Parameters<WASocket["sendMessage"]>[1]> {
    if (content.type === "media" && content.media) {
      const md = content.media;
      const caption = content.text || md.caption;
      // ref is an opaque URL/handle — Baileys downloads from the URL (egress via the
      // host IP; per-session proxy is a Direction, not yet in code). // VALIDAR-E2E
      const url = { url: md.ref };
      if (md.type === "image") {
        return { image: url, caption, mimetype: md.mimetype };
      }
      if (md.type === "video") {
        return { video: url, caption, mimetype: md.mimetype };
      }
      return { document: url, caption, mimetype: md.mimetype ?? "application/octet-stream" };
    }
    // Card: text + the link's NATIVE PREVIEW. When the worker resolved the HERO
    // (preview.hero), it UPLOADS the full image and builds the WAUrlInfo with
    // `highQualityThumbnail` (LARGE hero). Without a hero (only thumbnailJpeg/nothing), it
    // falls back to the PURE path (buildCardContent) — small preview, testable without a socket.
    const cardHero = await buildHeroCard(content, this.waUploadToServer);
    const card = cardHero ?? buildCardContent(content);
    return card as Parameters<WASocket["sendMessage"]>[1];
  }

  private async applyJitter(): Promise<void> {
    const { jitter_min_ms, jitter_max_ms } = this.deps.config;
    if (jitter_max_ms <= 0) return;
    const lo = Math.min(jitter_min_ms, jitter_max_ms);
    const hi = Math.max(jitter_min_ms, jitter_max_ms);
    const wait = lo + Math.floor(Math.random() * (hi - lo + 1));
    if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
  }

  // ── REACT — ingestion (⌛→✅/⚠️/❌). Best-effort. ───────────────────────────────
  async react(
    jid: Jid,
    messageId: MessageId,
    emoji: string,
    originalKey?: unknown,
  ): Promise<void> {
    if (!this.open || !this.sock) return; // best-effort
    try {
      // Reacting requires the EXACT key of the target message. Uses the full ORIGINAL
      // key (from the inbound/`campanha_link_status.key`) when present — it carries the
      // correct `fromMe` AND `participant`. The OWNER's own message in a group (posted by
      // another device of the same number) is `fromMe:true`; WhatsApp WEB is strict and does
      // NOT match the message with the wrong `fromMe` → invisible react on web (the phone
      // tolerates it). Fallback (no key): reconstructs the minimum for a third-party inbound.
      const ko = originalKey as WAMessageKey | null | undefined;
      const key: WAMessageKey =
        ko && ko.id ? ko : { remoteJid: jid, id: messageId as string, fromMe: false };
      await this.sock.sendMessage(jid, { react: { text: emoji, key } });
    } catch (e) {
      // best-effort — doesn't propagate, but LOGS (it used to be a silent catch → invisible failure).
      console.warn(
        `[baileys] react failed on ${jid}/${messageId as string}:`,
        (e as Error)?.message ?? e,
      );
    }
  }

  // ── GROUP PHOTO — on-demand preview URL (web caches it; never persisted). ─────
  async profilePictureUrl(jid: string): Promise<string | null> {
    try {
      if (!this.sock) return null;
      return (await this.sock.profilePictureUrl(jid as string, "preview")) ?? null;
    } catch {
      return null; // no picture / privacy / not found
    }
  }

  // ── REVOKE — "delete for everyone". Best-effort, only the number that sent. §Envio. ─
  async revoke(jid: Jid, messageId: MessageId): Promise<void> {
    if (!this.open || !this.sock) return; // best-effort
    try {
      // fromMe:true — only the number that sent can, within the revoke window.
      const key: WAMessageKey = { remoteJid: jid, id: messageId as string, fromMe: true };
      await this.sock.sendMessage(jid, { delete: key });
    } catch {
      // best-effort — silently swallows "what couldn't be deleted" (void).
    }
  }

  // ── GROUP READS (A17) — port of GroupReaderTransport for the invite router.
  //    Only meaningful for a chip that is ADMIN of the group; a non-admin chip is
  //    rejected by Baileys itself (groupInviteCode) and the caller (worker) treats it
  //    as ineligible. They mirror `send`'s open-socket guard. ─────────────────────
  async readGroupMetadata(jid: Jid): Promise<GroupMetadata> {
    if (!this.open || !this.sock || this.endedTerminal) {
      throw this.readError("NotConnected", "socket is not open");
    }
    let md: Awaited<ReturnType<WASocket["groupMetadata"]>>;
    try {
      md = await this.sock.groupMetadata(jid as string);
    } catch (e) {
      throw this.readError("ReadFailed", e instanceof Error ? e.message : String(e));
    }
    // amAdmin from the participant list itself (independent of the persisted flag).
    // `admin` is "admin" | "superadmin" | null on the pinned version. // WIRE-PROD: revalidate
    // the shape against the lib's pinned version (same caveat as integracao-zap.md §Gaps).
    const amAdmin = deriveAmAdmin(
      md.participants,
      this.sock.user?.id,
      areJidsSameUser,
    );
    return {
      jid,
      members: md.participants.length,
      amAdmin,
      adminOnly: md.announce === true,
    };
  }

  // ONE group's snapshot (jid/subject/members/participants), shaped like a single
  // GroupsEvent element — for the per-group resync on enable (reconcileOneGroup,
  // NO reaper). Mirrors readParticipatingGroups's mapping for one group.
  async readOneGroup(jid: Jid): Promise<GroupsEvent[number]> {
    if (!this.open || !this.sock || this.endedTerminal) {
      throw this.readError("NotConnected", "socket is not open");
    }
    let md: Awaited<ReturnType<WASocket["groupMetadata"]>>;
    try {
      md = await this.sock.groupMetadata(jid as string);
    } catch (e) {
      throw this.readError("ReadFailed", e instanceof Error ? e.message : String(e));
    }
    const participants = Array.isArray(md.participants)
      ? md.participants.map((p) => jidNormalizedUser(p.id))
      : [];
    return {
      jid: jid as string as DiscoveredGroup["jid"],
      subject: md.subject ?? "",
      members: md.size ?? participants.length,
      participants,
    };
  }

  async readInviteCode(jid: Jid): Promise<string> {
    if (!this.open || !this.sock || this.endedTerminal) {
      throw this.readError("NotConnected", "socket is not open");
    }
    // groupInviteCode ONLY works for an admin — Baileys rejects it for non-admins (403/
    // "not-authorized"). We map that case to NotAdmin; the caller treats it as
    // "this chip won't do" and tries the next candidate. // WIRE-PROD: confirm the
    // not-authorized error string on the pinned version.
    let code: string | undefined;
    try {
      code = await this.sock.groupInviteCode(jid as string);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw this.readError(classifyInviteError(msg), msg);
    }
    if (!code) throw this.readError("NoCode", "groupInviteCode empty");
    return code;
  }

  // ── Internals ────────────────────────────────────────────────────────────────
  private error(error: SendError, detail?: string): SendErrorResult {
    return { error, detail };
  }

  private readError(
    error: GroupReadError,
    detail?: string,
  ): GroupReadErrorResult {
    return { error, detail };
  }

  private emit<E>(set: Set<Hook<E>>, e: E): void {
    for (const cb of set) cb(e);
  }
}
