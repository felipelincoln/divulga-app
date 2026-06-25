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
  EstadoSessao,
  GroupsEvento,
  MembrosDeltaEvento,
  LoggedOutEvento,
  OpenEvento,
  QrEvento,
} from "@divulga/contracts";
import type { TransporteEtiquetado } from "@divulga/transport";

import { NOTIF_NOOP, type NotificacoesPort } from "../notificacoes/port.js";

const STABLE_MS = 30_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_TETO_MS = 60_000;
const TETO_RECONEXOES = 8;

export interface SessaoChipDeps {
  transport: TransporteEtiquetado;
  /** Persiste a transição de estado (chip.estado_sessao) + telefone no open. */
  persistirEstado: (estado: EstadoSessao, telefone?: string) => Promise<void>;
  /** Discovery: reconcilia membership a partir do snapshot de grupos. */
  reconciliarMembership: (grupos: GroupsEvento) => Promise<void>;
  /** Push de entrar/sair de membro → aplica delta no membros_count (opcional). */
  aplicarMembrosDelta?: (e: MembrosDeltaEvento) => Promise<void>;
  /** Publica o QR cru ao front. */
  publicarQr: (qr: string) => void;
  /** Descarta a credencial cifrada + emite alerta (logout terminal). */
  descartarCredencial: (e: LoggedOutEvento) => Promise<void>;
  /** Notifica o usuário (chip_deslogado / chip_estacionado). */
  notificar: (tipo: "chip_deslogado" | "chip_estacionado") => void;
  /**
   * Porta de notificações in-app (efeito colateral aditivo). Default = no-op.
   * - queda transitória/replaced/restart → emite `chip_caiu` (alarme que pisca);
   * - reconexão (onOpen) → RESOLVE `chip_caiu` (auto-resolução do estado oposto);
   * - logout terminal → `chip_deslogado`; teto de reconexões → `chip_estacionado`.
   * Exige `chipId` p/ a entidade-alvo do deep-link.
   */
  notif?: NotificacoesPort;
  /** id do chip — entidadeRef das notificações. */
  chipId?: string;
  /** Acorda o loop de consumo quando a sessão abre. */
  acordarConsumo: () => void;
  now?: () => Date;
  /** Agendador de reconexão (injetável p/ testes). */
  agendar?: (ms: number, fn: () => void) => void;
  rng?: () => number;
}

export class SessaoChip {
  private estado: EstadoSessao = "desconectado";
  private reconexoesConsecutivas = 0;
  private abertoDesdeMs: number | null = null;
  private readonly deps: SessaoChipDeps;
  private readonly now: () => Date;
  private readonly agendar: (ms: number, fn: () => void) => void;
  private readonly rng: () => number;
  private readonly notif: NotificacoesPort;
  private readonly chipId: string | undefined;
  private readonly unsubs: Array<() => void> = [];

  constructor(deps: SessaoChipDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.agendar = deps.agendar ?? ((ms, fn) => void setTimeout(fn, ms));
    this.rng = deps.rng ?? Math.random;
    this.notif = deps.notif ?? NOTIF_NOOP;
    this.chipId = deps.chipId;
  }

  /** Emite uma notificação de chip (só quando há chipId fiado). Best-effort. */
  private notificarChip(tipo: "chip_caiu" | "chip_deslogado" | "chip_estacionado"): void {
    if (this.chipId === undefined) return;
    void this.notif.emitir({ tipo, entidadeRef: this.chipId });
  }

  /** AUTO-RESOLUÇÃO: o chip reconectou → resolve o alarme `chip_caiu` aberto. */
  private resolverQueda(): void {
    if (this.chipId === undefined) return;
    void this.notif.resolver({ tipo: "chip_caiu", entidadeRef: this.chipId });
  }

  estadoAtual(): EstadoSessao {
    return this.estado;
  }

  operavel(): boolean {
    return this.estado === "aberto";
  }

  /** Liga os hooks do transporte e sobe o socket. */
  async iniciar(): Promise<void> {
    const t = this.deps.transport;
    this.unsubs.push(t.onQr((e: QrEvento) => this.onQr(e)));
    this.unsubs.push(t.onOpen((e: OpenEvento) => void this.onOpen(e)));
    this.unsubs.push(t.onGroups((e: GroupsEvento) => void this.onGroups(e)));
    if (this.deps.aplicarMembrosDelta) {
      this.unsubs.push(
        t.onMembrosDelta((e: MembrosDeltaEvento) => void this.onMembrosDelta(e)),
      );
    }
    this.unsubs.push(t.onLoggedOut((e: LoggedOutEvento) => void this.onLoggedOut(e)));
    await t.connect();
  }

  private async setEstado(estado: EstadoSessao, telefone?: string): Promise<void> {
    this.estado = estado;
    await this.deps.persistirEstado(estado, telefone);
  }

  private onQr(e: QrEvento): void {
    void this.setEstado("qr_pendente");
    this.deps.publicarQr(e.qr);
  }

  private async onOpen(e: OpenEvento): Promise<void> {
    this.reconexoesConsecutivas = 0;
    this.abertoDesdeMs = this.now().getTime();
    await this.setEstado("aberto", e.telefone);
    // AUTO-RESOLUÇÃO: abriu de novo → o alarme `chip_caiu` (queda transitória) some.
    this.resolverQueda();
    this.deps.acordarConsumo();
  }

  private async onGroups(e: GroupsEvento): Promise<void> {
    await this.deps.reconciliarMembership(e);
  }

  private async onMembrosDelta(e: MembrosDeltaEvento): Promise<void> {
    await this.deps.aplicarMembrosDelta?.(e);
  }

  private async onLoggedOut(e: LoggedOutEvento): Promise<void> {
    // STABLE_MS: se ficou aberto tempo suficiente, zera o backoff acumulado.
    if (this.abertoDesdeMs !== null && this.now().getTime() - this.abertoDesdeMs >= STABLE_MS) {
      this.reconexoesConsecutivas = 0;
    }
    this.abertoDesdeMs = null;

    switch (e.classe) {
      case "terminal":
        await this.setEstado("deslogado");
        await this.deps.descartarCredencial(e);
        this.deps.notificar("chip_deslogado");
        this.notificarChip("chip_deslogado"); // terminal: pede QR novo (não auto-resolve).
        return; // NÃO reconecta

      case "replaced":
        // 440: reconecta no máx 1×; loop → estaciona (bug de orquestração no lease).
        if (this.reconexoesConsecutivas >= 1) {
          await this.estacionar();
          return;
        }
        // Número caiu mas vai tentar voltar → alarme `chip_caiu` (auto-resolve no open).
        this.notificarChip("chip_caiu");
        this.reconexoesConsecutivas += 1;
        await this.reconectar(0);
        return;

      case "restart":
        this.notificarChip("chip_caiu"); // 515: caiu, reconecta já (auto-resolve no open).
        await this.reconectar(0);
        return;

      case "transitorio":
      default: {
        this.reconexoesConsecutivas += 1;
        if (this.reconexoesConsecutivas > TETO_RECONEXOES) {
          await this.estacionar();
          return;
        }
        // Queda transitória: alarme que pisca → coalesce em "1 (×N)"; resolve no open.
        this.notificarChip("chip_caiu");
        await this.reconectar(this.backoffMs());
        return;
      }
    }
  }

  private backoffMs(): number {
    const exp = Math.min(
      BACKOFF_BASE_MS * 2 ** (this.reconexoesConsecutivas - 1),
      BACKOFF_TETO_MS,
    );
    const jitter = Math.floor(this.rng() * BACKOFF_BASE_MS);
    return exp + jitter;
  }

  private async reconectar(delayMs: number): Promise<void> {
    await this.setEstado("desconectado");
    this.agendar(delayMs, () => void this.deps.transport.connect());
  }

  private async estacionar(): Promise<void> {
    await this.setEstado("estacionado");
    this.deps.notificar("chip_estacionado");
    // Promove o alarme transitório `chip_caiu` ao estado terminal `chip_estacionado`:
    // resolve a queda (não pisca mais) e emite o aviso de estacionamento.
    this.resolverQueda();
    this.notificarChip("chip_estacionado");
    await this.deps.transport.destroy();
  }

  /** Perda de lease → destroy imediato (anti split-brain). */
  async perdeuLease(): Promise<void> {
    await this.deps.transport.destroy();
    await this.setEstado("desconectado");
  }

  /** Desliga os hooks (encerramento do runner). */
  parar(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
  }
}
