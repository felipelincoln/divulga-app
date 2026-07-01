// CHIP SESSION — state machine wiring the Transport hooks. DESIGN §8.
//
// States = the contract's EstadoSessao: disconnected · qr_pending · open ·
// logged_out · parked.
//
//   connect() → [onQr → qr_pending] → onOpen → OPEN (+ onGroups → discovery)
//   onLoggedOut(terminal) → logged_out (discards credential, asks for a new QR)
//   transient/restart/replaced close → reconnects (backoff) → OPEN
//   reconnect ceiling → PARKED (leaves the pool)
//
// Reconnection by ClasseDesconexao (disconnect class):
//   terminal    → logged_out, does NOT reconnect
//   replaced    → reconnects ≤1×, otherwise alarm
//   restart     → reconnects right away
//   transient   → exp backoff (60s cap) + jitter; reset only after STABLE_MS open
//
// Lease ↔ socket (single-owner): lost the lease → immediate destroy() (anti split-brain).

import type {
  SessionState,
  GroupsEvent,
  GroupLeftEvent,
  MembersDeltaEvent,
  LoggedOutEvent,
  OpenEvent,
  QrEvent,
} from "@divulga/contracts";
import type { LabeledTransport } from "@divulga/transport";

const STABLE_MS = 30_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;
const RECONNECT_CEILING = 8;

export interface ChipSessionDeps {
  transport: LabeledTransport;
  /** Persists the state transition (chip.estado_sessao) + phone on open. */
  persistState: (state: SessionState, phone?: string) => Promise<void>;
  /** Discovery: reconciles membership from the groups snapshot. */
  reconcileMembership: (groups: GroupsEvent) => Promise<void>;
  /**
   * groups.upsert push → chip joined new group(s). INCREMENTAL per-group reconcile
   * (NO reaper); a full reconcile of this partial set would mass-reap the chip's
   * other groups (optional).
   */
  upsertGroups?: (groups: GroupsEvent) => Promise<void>;
  /**
   * group-left push → chip was removed from a group. Drops its participation
   * (best-effort; the reconcile is the guaranteed catch) (optional).
   */
  leaveGroup?: (e: GroupLeftEvent) => Promise<void>;
  /** Member join/leave push → applies the delta to membros_count (optional). */
  applyMembersDelta?: (e: MembersDeltaEvent) => Promise<void>;
  /** Publishes the raw QR to the front. */
  publishQr: (qr: string) => void;
  /** Discards the encrypted credential + emits an alert (terminal logout). */
  discardCredential: (e: LoggedOutEvent) => Promise<void>;
  /** Notifies the user (chip_deslogado / chip_estacionado). */
  notify: (type: "chip_logged_out" | "chip_parked") => void;
  /** Wakes the consumption loop when the session opens. */
  wakeConsumption: () => void;
  /**
   * Appends a chip ACTIVITY event (the Registros log).
   * Session transitions: first open vs reconnect are distinguished, and every drop
   * carries its reason ("por que o chip caiu"). Best-effort (the impl never throws).
   */
  recordEvent?: (
    type: "session_open" | "session_reconnect" | "session_drop",
    detail?: string
  ) => void;
  now?: () => Date;
  /** Reconnection scheduler (injectable for tests). */
  schedule?: (ms: number, fn: () => void) => void;
  rng?: () => number;
}

export class ChipSession {
  private state: SessionState = "disconnected";
  private consecutiveReconnects = 0;
  private openSinceMs: number | null = null;
  private readonly deps: ChipSessionDeps;
  private readonly now: () => Date;
  private readonly schedule: (ms: number, fn: () => void) => void;
  private readonly rng: () => number;
  private readonly unsubs: Array<() => void> = [];

  constructor(deps: ChipSessionDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.schedule = deps.schedule ?? ((ms, fn) => void setTimeout(fn, ms));
    this.rng = deps.rng ?? Math.random;
  }

  currentState(): SessionState {
    return this.state;
  }

  operable(): boolean {
    return this.state === "open";
  }

  /** Wires the transport hooks and brings up the socket. */
  async start(): Promise<void> {
    const t = this.deps.transport;
    this.unsubs.push(t.onQr((e: QrEvent) => this.onQr(e)));
    this.unsubs.push(t.onOpen((e: OpenEvent) => void this.onOpen(e)));
    this.unsubs.push(t.onGroups((e: GroupsEvent) => void this.onGroups(e)));
    if (this.deps.upsertGroups) {
      this.unsubs.push(
        t.onGroupsUpsert((e: GroupsEvent) => void this.onGroupsUpsert(e)),
      );
    }
    if (this.deps.leaveGroup) {
      this.unsubs.push(
        t.onGroupLeft((e: GroupLeftEvent) => void this.onGroupLeft(e)),
      );
    }
    if (this.deps.applyMembersDelta) {
      this.unsubs.push(
        t.onMembersDelta((e: MembersDeltaEvent) => void this.onMembersDelta(e)),
      );
    }
    this.unsubs.push(t.onLoggedOut((e: LoggedOutEvent) => void this.onLoggedOut(e)));
    await t.connect();
  }

  private async setState(state: SessionState, phone?: string): Promise<void> {
    this.state = state;
    await this.deps.persistState(state, phone);
  }

  private onQr(e: QrEvent): void {
    void this.setState("qr_pending");
    this.deps.publishQr(e.qr);
  }

  private async onOpen(e: OpenEvent): Promise<void> {
    // A non-zero reconnect counter at open time means this is a RECONNECT (came back
    // after a drop), not a fresh pairing — log them distinctly.
    const wasReconnect = this.consecutiveReconnects > 0;
    this.consecutiveReconnects = 0;
    this.openSinceMs = this.now().getTime();
    await this.setState("open", e.phone);
    this.deps.recordEvent?.(
      wasReconnect ? "session_reconnect" : "session_open",
      wasReconnect ? "Reconectou" : "Conectado"
    );
    this.deps.wakeConsumption();
  }

  private async onGroups(e: GroupsEvent): Promise<void> {
    await this.deps.reconcileMembership(e);
  }

  private async onGroupsUpsert(e: GroupsEvent): Promise<void> {
    await this.deps.upsertGroups?.(e);
  }

  private async onGroupLeft(e: GroupLeftEvent): Promise<void> {
    await this.deps.leaveGroup?.(e);
  }

  private async onMembersDelta(e: MembersDeltaEvent): Promise<void> {
    await this.deps.applyMembersDelta?.(e);
  }

  private async onLoggedOut(e: LoggedOutEvent): Promise<void> {
    // STABLE_MS: if it stayed open long enough, reset the accumulated backoff.
    if (this.openSinceMs !== null && this.now().getTime() - this.openSinceMs >= STABLE_MS) {
      this.consecutiveReconnects = 0;
    }
    this.openSinceMs = null;

    switch (e.klass) {
      case "terminal":
        await this.setState("logged_out");
        await this.deps.discardCredential(e);
        this.deps.notify("chip_logged_out");
        return; // does NOT reconnect

      case "replaced":
        // 440: reconnects at most 1×; loop → parks (lease orchestration bug).
        if (this.consecutiveReconnects >= 1) {
          await this.park();
          return;
        }
        // Number dropped but will try to come back (reconnects; auto-recovers on open).
        this.deps.recordEvent?.("session_drop", "Conflito de sessão (440)");
        this.consecutiveReconnects += 1;
        await this.reconnect(0);
        return;

      case "restart":
        // 515: dropped, reconnects now.
        this.deps.recordEvent?.("session_drop", "Stream reiniciado (515)");
        await this.reconnect(0);
        return;

      case "transient":
      default: {
        this.consecutiveReconnects += 1;
        if (this.consecutiveReconnects > RECONNECT_CEILING) {
          await this.park();
          return;
        }
        this.deps.recordEvent?.(
          "session_drop",
          `Queda transitória (tentativa ${this.consecutiveReconnects})`
        );
        await this.reconnect(this.backoffMs());
        return;
      }
    }
  }

  private backoffMs(): number {
    const exp = Math.min(
      BACKOFF_BASE_MS * 2 ** (this.consecutiveReconnects - 1),
      BACKOFF_CAP_MS,
    );
    const jitter = Math.floor(this.rng() * BACKOFF_BASE_MS);
    return exp + jitter;
  }

  private async reconnect(delayMs: number): Promise<void> {
    await this.setState("disconnected");
    this.schedule(delayMs, () => void this.deps.transport.connect());
  }

  private async park(): Promise<void> {
    await this.setState("parked");
    this.deps.notify("chip_parked");
    await this.deps.transport.destroy();
  }

  /** Lease loss → immediate destroy (anti split-brain). */
  async lostLease(): Promise<void> {
    await this.deps.transport.destroy();
    await this.setState("disconnected");
  }

  /** Tears down the hooks (runner shutdown). */
  stop(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
  }
}
