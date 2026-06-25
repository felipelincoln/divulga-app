// SESSÃO DO CHIP — máquina de estados wirando os hooks do Transport. DESIGN §8.
//
// Estados = EstadoSessao do contrato: desconectado · qr_pendente · aberto ·
// deslogado · estacionado.
//
//   connect() → [onQr → qr_pendente] → onOpen → ABERTO (+ onGroups → discovery)
//   onLoggedOut(terminal) → deslogado (descarta cred, pede QR novo)
//   close transitório/restart/replaced → reconecta (backoff) → ABERTO
//   teto de reconexões → ESTACIONADO (sai do pool)
//
// Reconexão por ClasseDesconexao:
//   terminal    → deslogado, NÃO reconecta
//   replaced    → reconecta ≤1×, senão alarme
//   restart     → reconecta já
//   transitorio → backoff exp (teto 60s) + jitter; reset só após STABLE_MS aberto
//
// Lease ↔ socket (single-owner): perdeu o lease → destroy() imediato (anti split-brain).

import type {
  SessionState,
  GroupsEvent,
  MembersDeltaEvent,
  LoggedOutEvent,
  OpenEvent,
  QrEvent,
} from "@divulga/contracts";
import type { LabeledTransport } from "@divulga/transport";

import { NOTIF_NOOP, type NotificationsPort } from "../notificacoes/port.js";

const STABLE_MS = 30_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;
const TETO_RECONEXOES = 8;

export interface ChipSessionDeps {
  transport: LabeledTransport;
  /** Persiste a transição de estado (chip.estado_sessao) + telefone no open. */
  persistState: (state: SessionState, phone?: string) => Promise<void>;
  /** Discovery: reconcilia membership a partir do snapshot de grupos. */
  reconcileMembership: (groups: GroupsEvent) => Promise<void>;
  /** Push de entrar/sair de membro → aplica delta no membros_count (opcional). */
  applyMembersDelta?: (e: MembersDeltaEvent) => Promise<void>;
  /** Publica o QR cru ao front. */
  publishQr: (qr: string) => void;
  /** Descarta a credencial cifrada + emite alerta (logout terminal). */
  discardCredential: (e: LoggedOutEvent) => Promise<void>;
  /** Notifica o usuário (chip_deslogado / chip_estacionado). */
  notify: (type: "chip_deslogado" | "chip_estacionado") => void;
  /**
   * Porta de notificações in-app (efeito colateral aditivo). Default = no-op.
   * - queda transitória/replaced/restart → emite `chip_caiu` (alarme que pisca);
   * - reconexão (onOpen) → RESOLVE `chip_caiu` (auto-resolução do estado oposto);
   * - logout terminal → `chip_deslogado`; teto de reconexões → `chip_estacionado`.
   * Exige `chipId` p/ a entidade-alvo do deep-link.
   */
  notif?: NotificationsPort;
  /** id do chip — entidadeRef das notificações. */
  chipId?: string;
  /** Acorda o loop de consumo quando a sessão abre. */
  wakeConsumption: () => void;
  now?: () => Date;
  /** Agendador de reconexão (injetável p/ testes). */
  schedule?: (ms: number, fn: () => void) => void;
  rng?: () => number;
}

export class ChipSession {
  private state: SessionState = "desconectado";
  private consecutiveReconnects = 0;
  private openSinceMs: number | null = null;
  private readonly deps: ChipSessionDeps;
  private readonly now: () => Date;
  private readonly schedule: (ms: number, fn: () => void) => void;
  private readonly rng: () => number;
  private readonly notif: NotificationsPort;
  private readonly chipId: string | undefined;
  private readonly unsubs: Array<() => void> = [];

  constructor(deps: ChipSessionDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.schedule = deps.schedule ?? ((ms, fn) => void setTimeout(fn, ms));
    this.rng = deps.rng ?? Math.random;
    this.notif = deps.notif ?? NOTIF_NOOP;
    this.chipId = deps.chipId;
  }

  /** Emite uma notificação de chip (só quando há chipId fiado). Best-effort. */
  private notifyChip(type: "chip_caiu" | "chip_deslogado" | "chip_estacionado"): void {
    if (this.chipId === undefined) return;
    void this.notif.emit({ type, entityRef: this.chipId });
  }

  /** AUTO-RESOLUÇÃO: o chip reconectou → resolve o alarme `chip_caiu` aberto. */
  private resolveDrop(): void {
    if (this.chipId === undefined) return;
    void this.notif.resolve({ type: "chip_caiu", entityRef: this.chipId });
  }

  currentState(): SessionState {
    return this.state;
  }

  operable(): boolean {
    return this.state === "aberto";
  }

  /** Liga os hooks do transporte e sobe o socket. */
  async start(): Promise<void> {
    const t = this.deps.transport;
    this.unsubs.push(t.onQr((e: QrEvent) => this.onQr(e)));
    this.unsubs.push(t.onOpen((e: OpenEvent) => void this.onOpen(e)));
    this.unsubs.push(t.onGroups((e: GroupsEvent) => void this.onGroups(e)));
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
    void this.setState("qr_pendente");
    this.deps.publishQr(e.qr);
  }

  private async onOpen(e: OpenEvent): Promise<void> {
    this.consecutiveReconnects = 0;
    this.openSinceMs = this.now().getTime();
    await this.setState("aberto", e.phone);
    // AUTO-RESOLUÇÃO: abriu de novo → o alarme `chip_caiu` (queda transitória) some.
    this.resolveDrop();
    this.deps.wakeConsumption();
  }

  private async onGroups(e: GroupsEvent): Promise<void> {
    await this.deps.reconcileMembership(e);
  }

  private async onMembersDelta(e: MembersDeltaEvent): Promise<void> {
    await this.deps.applyMembersDelta?.(e);
  }

  private async onLoggedOut(e: LoggedOutEvent): Promise<void> {
    // STABLE_MS: se ficou aberto tempo suficiente, zera o backoff acumulado.
    if (this.openSinceMs !== null && this.now().getTime() - this.openSinceMs >= STABLE_MS) {
      this.consecutiveReconnects = 0;
    }
    this.openSinceMs = null;

    switch (e.klass) {
      case "terminal":
        await this.setState("deslogado");
        await this.deps.discardCredential(e);
        this.deps.notify("chip_deslogado");
        this.notifyChip("chip_deslogado"); // terminal: pede QR novo (não auto-resolve).
        return; // NÃO reconecta

      case "replaced":
        // 440: reconecta no máx 1×; loop → estaciona (bug de orquestração no lease).
        if (this.consecutiveReconnects >= 1) {
          await this.park();
          return;
        }
        // Número caiu mas vai tentar voltar → alarme `chip_caiu` (auto-resolve no open).
        this.notifyChip("chip_caiu");
        this.consecutiveReconnects += 1;
        await this.reconnect(0);
        return;

      case "restart":
        this.notifyChip("chip_caiu"); // 515: caiu, reconecta já (auto-resolve no open).
        await this.reconnect(0);
        return;

      case "transitorio":
      default: {
        this.consecutiveReconnects += 1;
        if (this.consecutiveReconnects > TETO_RECONEXOES) {
          await this.park();
          return;
        }
        // Queda transitória: alarme que pisca → coalesce em "1 (×N)"; resolve no open.
        this.notifyChip("chip_caiu");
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
    await this.setState("desconectado");
    this.schedule(delayMs, () => void this.deps.transport.connect());
  }

  private async park(): Promise<void> {
    await this.setState("estacionado");
    this.deps.notify("chip_estacionado");
    // Promove o alarme transitório `chip_caiu` ao estado terminal `chip_estacionado`:
    // resolve a queda (não pisca mais) e emite o aviso de estacionamento.
    this.resolveDrop();
    this.notifyChip("chip_estacionado");
    await this.deps.transport.destroy();
  }

  /** Perda de lease → destroy imediato (anti split-brain). */
  async lostLease(): Promise<void> {
    await this.deps.transport.destroy();
    await this.setState("desconectado");
  }

  /** Desliga os hooks (encerramento do runner). */
  stop(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
  }
}
