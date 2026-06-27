// Transport INTERFACE — the dumb per-number gateway (1 chip = 1 number = 1 socket).
//
// Delivers raw MECHANISMS: open session, send, receive, list groups, receipts —
// and nothing more. Knows nothing about product/campaign/job/cooldown; invents
// no pacing; assigns no group. Exposes raw HOOKS; who consumes each is the layer
// above's concern. Implementation: BaileysTransport (real). REAL-ONLY — there is
// no fake/mock impl. (integracao-zap.md; arquitetura.md §4/§9)
//
// The hook names/payloads come from integracao-zap.md §"O que é" and §"Conversa com".

import { z } from "zod";
import { jidSchema, messageIdSchema } from "./ids.js";
import type { Jid, MessageId } from "./ids.js";
import {
  disconnectClassSchema,
  sendErrorSchema,
  groupReadErrorSchema,
} from "./enums.js";
import { postSchema, type Post, type PostPreview } from "./post.js";

// ═══════════════════════════════════════════════════════════════════════════
// HOOK PAYLOADS
// ═══════════════════════════════════════════════════════════════════════════

// onQr — raw QR for the front to render (connection.update → `qr` event).
export const qrEventSchema = z.object({ qr: z.string() });
export type QrEvent = z.infer<typeof qrEventSchema>;

// onPairingCode — 8-char code the user types on the phone (WhatsApp → Aparelhos
// conectados → Conectar um aparelho → Conectar com número de telefone). Emitted
// ALONGSIDE the QR when the phone is known: the front offers both options. Comes
// from sock.requestPairingCode(phone), requested once on the fresh/unregistered socket.
export const pairingCodeEventSchema = z.object({ code: z.string() });
export type PairingCodeEvent = z.infer<typeof pairingCodeEventSchema>;

// onOpen(phone) — session opened; phone of the connected number.
export const openEventSchema = z.object({ phone: z.string() });
export type OpenEvent = z.infer<typeof openEventSchema>;

// onLoggedOut — TERMINAL disconnect (401/403/device_removed): discard creds,
// alert the owner, request a fresh QR. Does not reconnect.
export const loggedOutEventSchema = z.object({
  // class is always "terminal" here; carried for tracing.
  klass: disconnectClassSchema,
  status_code: z.number().int().optional(),
  reason: z.string().optional(),
});
export type LoggedOutEvent = z.infer<typeof loggedOutEventSchema>;

// onGroups — discovery on `open` (groupFetchAllParticipating). Membership
// snapshot {jid, subject}[]. Becomes the per-chip curation.
export const discoveredGroupSchema = z.object({
  jid: jidSchema,
  subject: z.string(),
  /** Participant count in the discovery snapshot (best-effort). */
  members: z.number().int().nonnegative().optional(),
  /** Participant IDs (lid/jid) — basis for the member diff (group member). */
  participants: z.array(z.string()).optional(),
});
export type DiscoveredGroup = z.infer<typeof discoveredGroupSchema>;
export const groupsEventSchema = z.array(discoveredGroupSchema);
export type GroupsEvent = z.infer<typeof groupsEventSchema>;

// onMembersDelta — group-participants.update (push, zero query). Membership
// variation (+N join / -N leave); promote/demote/modify do NOT touch the count.
// Does NOT carry the absolute total, only the delta — the absolute comes from
// discovery/reconcile.
export const membersDeltaEventSchema = z.object({
  jid: jidSchema,
  author: z.string(),
  participants: z.array(z.string()),
  delta: z.number().int(),
});
export type MembersDeltaEvent = z.infer<typeof membersDeltaEventSchema>;

// onGroupLeft — THIS chip left a group (group-participants.update with
// action="remove" carrying our own jid). Real-time, best-effort: LID↔phone-jid
// ambiguity may miss it — the reconcile on Sincronizar/reconnect is the guaranteed
// catch. Carries only the jid; the consumer drops the chip's participation.
export const groupLeftEventSchema = z.object({ jid: jidSchema });
export type GroupLeftEvent = z.infer<typeof groupLeftEventSchema>;

// onInbound — group msg already filtered at the edge (notify/append, @g.us only,
// 90s anti-replay, echo-guard via `sent`, per-connection level-1 `seen` dedup).
// `key` is opaque (for applying react downstream). (integracao-zap.md §Ingestão)
export const inboundEventSchema = z.object({
  group_jid: jidSchema,
  message_id: messageIdSchema,
  text: z.string(),
  // raw Baileys key (WAMessageKey) — opaque here; used for react/revoke.
  key: z.unknown(),
});
export type InboundEvent = z.infer<typeof inboundEventSchema>;

// onReceipts — per-participant group receipt, RAW (volatile, partial, positives
// only). userJid is a LID (a stable per-person pseudonym, not the phone number).
// Interpreting (reach floor ≥N) and attributing (by messageId) is downstream.
// (integracao-zap.md §Receipts)
export const receiptSchema = z.object({
  message_id: messageIdSchema,
  user_jid: z.string(), // LID
  delivered_at: z.date().optional(),
  read_at: z.date().optional(),
});
export type Receipt = z.infer<typeof receiptSchema>;
export const receiptsEventSchema = z.array(receiptSchema);
export type ReceiptsEvent = z.infer<typeof receiptsEventSchema>;

// send(jid, content, messageId) — content is the rendered post (opaque to the
// transport). messageId comes from OUTSIDE (deterministic from the job id). Only
// sends with an `open` socket; otherwise a distinct synchronous error
// (NotConnected), no ack, no consumption. (integracao-zap.md §Envio)
export const sendContentSchema = postSchema;
// SendContent = the rendered post + a RUNTIME-only `previa.thumbnailJpeg` field
// (Buffer/Uint8Array). It does NOT enter the Zod schema (doesn't persist on the
// post nor travel on the wire-JSON — the serialized post is pure JSON): the thumb
// is resolved by the worker BEFORE sending and attached at the edge; the dumb
// transport just forwards it as the card's `jpegThumbnail`. (RUNTIME front — image
// in the preview)
export type SendContent = Omit<Post, "previa"> & {
  preview?: PostPreview & {
    /**
     * 192px thumbnail ALREADY composed (worker), ready for the card's `jpegThumbnail`.
     * LEGACY path (SMALL preview); the main path today is `hero`.
     */
    thumbnailJpeg?: Uint8Array;
    /**
     * Card HERO ALREADY composed by the worker (FULL image + thumb + dimensions).
     * RUNTIME-only (outside the Zod schema — doesn't persist on the post nor travel
     * on the wire): the transport UPLOADS the full `imagem` and builds the WAUrlInfo
     * `highQualityThumbnail`, triggering WhatsApp's LARGE HERO. (RUNTIME front — image
     * in the preview, replicating the legacy divulgador's buildHeroLinkPreview)
     */
    hero?: {
      /** FULL image (landscape 1200×630 or original) — uploaded via waUploadToServer. */
      image: Uint8Array;
      /** Small thumb (192px) — goes in the WAUrlInfo `jpegThumbnail`. */
      thumb: Uint8Array;
      /** Full-image width → `imageMessage.width`. */
      width: number;
      /** Full-image height → `imageMessage.height`. */
      height: number;
    };
  };
};

// Raw server ack ("accepted") returned by send. Idempotent by messageId (resend
// with the same messageId returns an ack normally; the transport doesn't
// distinguish "deduplicated by WhatsApp" from "delivered now").
export const sendAckSchema = z.object({
  message_id: messageIdSchema,
  aceito_em: z.date(),
});
export type SendAck = z.infer<typeof sendAckSchema>;

// Synchronous send error — refused with no ack, no consumption.
export const sendErrorResultSchema = z.object({
  error: sendErrorSchema,
  detail: z.string().optional(),
});
export type SendErrorResult = z.infer<typeof sendErrorResultSchema>;

// ═══════════════════════════════════════════════════════════════════════════
// Transport runner CONFIG (jitter received from outside — never invented).
// ═══════════════════════════════════════════════════════════════════════════
export const transportConfigSchema = z.object({
  jitter_min_ms: z.number().int().nonnegative(),
  jitter_max_ms: z.number().int().nonnegative(),
  /**
   * E.164 DIGITS ONLY (no `+`, no spaces) — the number this chip belongs to.
   * When present AND the socket is fresh/unregistered, the transport requests a
   * pairing code (sock.requestPairingCode) and emits onPairingCode alongside the
   * QR. Absent → only the QR is offered (back-compat).
   */
  pairingPhone: z.string().optional(),
});
export type TransportConfig = z.infer<typeof transportConfigSchema>;

// ═══════════════════════════════════════════════════════════════════════════
// THE INTERFACE — pure TS (hook-registration callbacks + actions). Zero I/O here;
// the implementations (Baileys/Fake) live in packages/transport.
// ═══════════════════════════════════════════════════════════════════════════

/** A hook's unsubscribe function. */
export type Unsubscribe = () => void;

/**
 * Auth persistence — the transport knows only these two hooks; crypto
 * (AES-256-GCM, key_id) and the database stay OUTSIDE it. loadAuth returns the
 * `{creds, keys}` blob (opaque) or null for a fresh pairing. (integracao-zap.md §Sessão)
 */
export interface AuthStore {
  loadAuth(): Promise<unknown | null>;
  saveAuth(blob: unknown): Promise<void>;
}

/**
 * Dumb per-number transport. The `on*` register raw hooks (the transport doesn't
 * know who consumes them); the actions (send/react/revoke/connect/logout/destroy)
 * drive the socket. The socket's life is tied to a live lease (single-owner),
 * whose algorithm belongs to the queue/orchestration — the transport just consumes it.
 */
export interface Transport {
  // ── Session / discovery hooks ─────────────────────────────────────────────
  /** Raw QR for the front to render. */
  onQr(cb: (e: QrEvent) => void): Unsubscribe;
  /**
   * 8-char pairing code (alternative to the QR). Fires ONLY when the chip's phone
   * is known (config.pairingPhone) and the socket is fresh/unregistered; the QR
   * still fires too — the front shows both. Best-effort: if WhatsApp refuses the
   * code, the QR remains the fallback.
   */
  onPairingCode(cb: (e: PairingCodeEvent) => void): Unsubscribe;
  /** Session opened — phone of the number. */
  onOpen(cb: (e: OpenEvent) => void): Unsubscribe;
  /** Terminal disconnect — discard creds, request a fresh QR. */
  onLoggedOut(cb: (e: LoggedOutEvent) => void): Unsubscribe;
  /** Group discovery on `open` (membership snapshot). */
  onGroups(cb: (e: GroupsEvent) => void): Unsubscribe;
  /**
   * groups.upsert (push) — THIS chip JOINED a new group (or one became visible).
   * INCREMENTAL: each element is a single-group snapshot, reconciled WITHOUT the
   * reaper (a full reconcile of a partial set would mass-reap the chip's other
   * groups). Real-time complement to onGroups.
   */
  onGroupsUpsert(cb: (e: GroupsEvent) => void): Unsubscribe;
  /**
   * THIS chip LEFT a group (real-time, best-effort) — group-participants.update
   * action="remove" carrying our own jid. Drops the chip's participation
   * incrementally; the reconcile is the guaranteed catch.
   */
  onGroupLeft(cb: (e: GroupLeftEvent) => void): Unsubscribe;
  /** group-participants.update (push) — per-group membership variation +N/-N. */
  onMembersDelta(cb: (e: MembersDeltaEvent) => void): Unsubscribe;

  // ── Ingestion / metrics hooks ─────────────────────────────────────────────
  /** Group msg already filtered at the edge (notify/append, anti-replay, echo-guard). */
  onInbound(cb: (e: InboundEvent) => void): Unsubscribe;
  /** Raw per-participant receipt (reach floor; interpreting is downstream). */
  onReceipts(cb: (e: ReceiptsEvent) => void): Unsubscribe;

  // ── Send actions ──────────────────────────────────────────────────────────
  /**
   * Sends to the group. messageId comes from OUTSIDE (deterministic from the job
   * id). Only with an `open` socket; otherwise rejects synchronously with
   * SendErrorResult (no ack, no consumption). Resend with the same messageId is
   * idempotent on the wire.
   */
  send(
    jid: Jid,
    content: SendContent,
    messageId: MessageId
  ): Promise<SendAck>;
  /**
   * Reacts to a message (ingestion: ⌛→✅/⚠️/❌). Best-effort.
   * `originalKey` = the RAW key of the target message (the inbound's WAMessageKey,
   * opaque here). It's the correct path: it carries exact `fromMe` + `participant`
   * — without it WhatsApp Web can't match the target message (the owner's own msg
   * is `fromMe:true`).
   */
  react(jid: Jid, messageId: MessageId, emoji: string, originalKey?: unknown): Promise<void>;
  /**
   * "Delete for everyone" — best-effort: only the number that sent it, within the
   * revoke window. Used by controls (revert). (integracao-zap.md §Envio)
   */
  revoke(jid: Jid, messageId: MessageId): Promise<void>;
  /**
   * On-demand group profile picture URL (preview). Best-effort: `null` on no
   * picture / privacy / not found / not connected. NOT persisted — the web caches it.
   */
  profilePictureUrl(jid: string): Promise<string | null>;

  // ── Socket lifecycle ──────────────────────────────────────────────────────
  /** Brings up the socket (fires onQr on pairing; onOpen on scan). */
  connect(): Promise<void>;
  /** Logs out (discards the encrypted creds). */
  logout(): Promise<void>;
  /** Stops the runner / closes the socket (lease loss → immediate stop). */
  destroy(): Promise<void>;
}

// ═══════════════════════════════════════════════════════════════════════════
// GROUP READS for the INVITE ROUTER (SIBLING port of Transport).
//
// Separate from the Transport interface (the dumb/cohesive SEND gateway): only
// the invite-router consumes these reads, and only via a group ADMIN chip. The
// SAME impl (BaileysTransport) fulfills both — the chip registry returns the same
// object, narrowed by a type-guard. (roteador-de-convite.md §Conversa com)
// ═══════════════════════════════════════════════════════════════════════════

/** Synchronous group-read error — refusal, no effect. */
export const groupReadErrorResultSchema = z.object({
  error: groupReadErrorSchema,
  detail: z.string().optional(),
});
export type GroupReadErrorResult = z.infer<
  typeof groupReadErrorResultSchema
>;

/** Group metadata read via an ADMIN chip (groupMetadata). */
export const groupMetadataSchema = z.object({
  jid: jidSchema,
  /** Current member count (participants.length). */
  members: z.number().int().nonnegative(),
  /** true if THIS number is admin/superadmin in the group. */
  amAdmin: z.boolean(),
  /** announce:true = only admins post (pre-send revalidation / Direction). */
  adminOnly: z.boolean(),
});
// `jid` in the public type is `Jid` (the manual Brand from ids.ts) — the same one
// `send`/`readInviteCode` receive — instead of the Zod brand (z.infer), to match
// without a cast.
export interface GroupMetadata {
  jid: Jid;
  members: number;
  amAdmin: boolean;
  adminOnly: boolean;
}

/**
 * Group reads for the invite router. Only a group ADMIN chip obtains an invite
 * code; a non-admin chip REJECTS (NotAdmin) — the router treats it as ineligible.
 * Sibling port of Transport (the same Baileys impl fulfills it).
 */
export interface GroupReaderTransport {
  /** sock.groupInviteCode(jid). Rejects NotConnected/NotAdmin/NoCode. */
  readInviteCode(jid: Jid): Promise<string>;
  /** sock.groupMetadata(jid) → count + flags. Rejects NotConnected. */
  readGroupMetadata(jid: Jid): Promise<GroupMetadata>;
  /**
   * sock.groupFetchAllParticipating() → COMPLETE snapshot of the groups the chip
   * participates in (1 call, with size). Used by the "Refresh" button and by the
   * reconcile: a group's absence from the return = the chip left it (set-difference/reaper).
   */
  readParticipatingGroups(): Promise<GroupsEvent>;
  /**
   * sock.groupMetadata(jid) → ONE group's snapshot ({jid, subject, members,
   * participants}), shaped like a single GroupsEvent element. Used by the
   * per-group resync on enable (reconcileOneGroup) — NO reaper.
   */
  readOneGroup(jid: Jid): Promise<GroupsEvent[number]>;
}
