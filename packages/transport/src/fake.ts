// FakeTransport — implementação completa da interface Transport, sem rede.
//
// Determinística e dirigida por FakeConfig + um driver de simulação (o endpoint
// dev do 02-arquitetura.md). É o que dev/testes usam (TRANSPORT=fake, default).
//
// Handshake (DESIGN §3.3): connect() → [onQr se qr_antes_de_abrir] → onOpen →
// onGroups (discovery no open). Respeita leaseGuard: perdeu o lease, não abre.
//
// send(): messageId vem de FORA (determinístico do id_pedido). Registra no
// echo-guard durável ANTES de "enviar", depois resolve SendAck. Idempotente por
// messageId. Simula erro/ban/queda conforme FakeConfig.
//
// Drivers de teste: simularInbound / simularReceipts disparam os hooks crus. O
// inbound fromMe é FILTRADO pelo echo-guard durável se o messageId foi nosso.

import type {
  Transport,
  TransportConfig,
  AuthStore,
  QrEvento,
  OpenEvento,
  LoggedOutEvento,
  GroupsEvento,
  GrupoDescoberto,
  InboundEvento,
  ReceiptsEvento,
  SendAck,
  SendContent,
  SendErroResultado,
  SendErro,
  ClasseDesconexao,
  Unsubscribe,
  Jid,
  MessageId,
  ChipId,
} from "@divulga/contracts";

import type { EchoGuard } from "./echo-guard.js";

// ───────────────────────────────────────────────────────────────────────────
// Config de simulação — TUDO dirigido por config; nada inventado.
// ───────────────────────────────────────────────────────────────────────────
export interface FakeConfig {
  /** Telefone emitido no onOpen. */
  telefone: string;
  /** Grupos emitidos no onGroups após "open" (discovery). */
  grupos: GrupoDescoberto[];
  /** Emite onQr antes de onOpen (simula pareamento por QR). */
  qr_antes_de_abrir?: boolean;
  /** Faz o send falhar (sempre, ou nas N primeiras vezes). */
  send_falha?: {
    erro: SendErro;
    quando: "sempre" | "n_vezes";
    n?: number;
    detalhe?: string;
  };
  /** Após N envios bem-sucedidos, dispara onLoggedOut(terminal) (ban). */
  ban_apos_n_envios?: number;
  /** Latência (ms) até resolver o SendAck. Default 0 (síncrono). */
  latencia_ack_ms?: number;
}

// ───────────────────────────────────────────────────────────────────────────
// Eventos de driver — o painel/endpoint dev chama estes p/ exercitar ingestão.
// ───────────────────────────────────────────────────────────────────────────

/** Registro de uma ação no-op (react/revoke/logout/destroy) p/ asserção. */
export interface ChamadaRegistrada {
  acao: "react" | "revoke" | "logout" | "destroy";
  jid?: Jid;
  messageId?: MessageId;
  emoji?: string;
}

export interface FakeTransportDeps {
  authStore: AuthStore;
  config: TransportConfig;
  leaseGuard: () => Promise<boolean>;
  chip_id: ChipId;
  echoGuard: EchoGuard;
  fakeConfig: FakeConfig;
}

type Hook<E> = (e: E) => void;

function registrar<E>(set: Set<Hook<E>>, cb: Hook<E>): Unsubscribe {
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

export class FakeTransport implements Transport {
  readonly kind = "fake" as const;

  private readonly qrHooks = new Set<Hook<QrEvento>>();
  private readonly openHooks = new Set<Hook<OpenEvento>>();
  private readonly loggedOutHooks = new Set<Hook<LoggedOutEvento>>();
  private readonly groupsHooks = new Set<Hook<GroupsEvento>>();
  private readonly inboundHooks = new Set<Hook<InboundEvento>>();
  private readonly receiptsHooks = new Set<Hook<ReceiptsEvento>>();

  /** Chamadas no-op registradas (asserção de teste). */
  readonly chamadas: ChamadaRegistrada[] = [];

  private aberto = false;
  private terminouTerminal = false;
  private enviosOk = 0;
  private sendFalhasRestantes: number;

  private readonly deps: FakeTransportDeps;

  constructor(deps: FakeTransportDeps) {
    this.deps = deps;
    const f = deps.fakeConfig.send_falha;
    this.sendFalhasRestantes =
      f?.quando === "n_vezes" ? (f.n ?? 1) : f ? Number.POSITIVE_INFINITY : 0;
  }

  // ── Registro de hooks ──────────────────────────────────────────────────────
  onQr(cb: Hook<QrEvento>): Unsubscribe {
    return registrar(this.qrHooks, cb);
  }
  onOpen(cb: Hook<OpenEvento>): Unsubscribe {
    return registrar(this.openHooks, cb);
  }
  onLoggedOut(cb: Hook<LoggedOutEvento>): Unsubscribe {
    return registrar(this.loggedOutHooks, cb);
  }
  onGroups(cb: Hook<GroupsEvento>): Unsubscribe {
    return registrar(this.groupsHooks, cb);
  }
  onInbound(cb: Hook<InboundEvento>): Unsubscribe {
    return registrar(this.inboundHooks, cb);
  }
  onReceipts(cb: Hook<ReceiptsEvento>): Unsubscribe {
    return registrar(this.receiptsHooks, cb);
  }

  // ── Ciclo de vida ───────────────────────────────────────────────────────────
  async connect(): Promise<void> {
    // Vida do socket amarrada ao lease (single-owner): sem lease, não abre.
    if (!(await this.deps.leaseGuard())) return;

    const fc = this.deps.fakeConfig;
    if (fc.qr_antes_de_abrir) {
      this.emit(this.qrHooks, { qr: `FAKE-QR-${this.deps.chip_id}` });
    }
    this.aberto = true;
    this.enviosOk = 0;
    this.terminouTerminal = false;
    this.emit(this.openHooks, { telefone: fc.telefone });
    // Discovery no open — snapshot de membership.
    this.emit(this.groupsHooks, fc.grupos);
  }

  async logout(): Promise<void> {
    this.aberto = false;
    this.chamadas.push({ acao: "logout" });
  }

  async destroy(): Promise<void> {
    this.aberto = false;
    this.chamadas.push({ acao: "destroy" });
  }

  // ── Envio ──────────────────────────────────────────────────────────────────
  async send(
    jid: Jid,
    _content: SendContent,
    messageId: MessageId,
  ): Promise<SendAck> {
    void jid;
    void _content;

    // Ban já disparado → socket morto: recusa como NotConnected.
    if (this.terminouTerminal || !this.aberto) {
      throw this.erro("NotConnected", "socket não está open");
    }

    // Falha configurada (sempre / n_vezes) → rejeita síncrono, SEM ack, SEM
    // consumir, SEM registrar no echo-guard (não foi pro wire).
    const f = this.deps.fakeConfig.send_falha;
    if (f && this.sendFalhasRestantes > 0) {
      this.sendFalhasRestantes -= 1;
      throw this.erro(f.erro, f.detalhe);
    }

    // Registra no echo-guard durável ANTES de "enviar" (o eco fromMe pode voltar
    // antes do ack). Idempotente por messageId.
    await this.deps.echoGuard.registrar(this.deps.chip_id, messageId);

    // `SendAck.message_id` é o brand Zod-inferido; `messageId` é o brand manual
    // de ids.ts. São o mesmo `string` em runtime — ponte de brand na fronteira.
    const ack: SendAck = {
      message_id: messageId as unknown as SendAck["message_id"],
      aceito_em: new Date(),
    };
    const lat = this.deps.fakeConfig.latencia_ack_ms ?? 0;
    if (lat > 0) {
      await new Promise<void>((r) => setTimeout(r, lat));
    }

    this.enviosOk += 1;
    // Ban após N envios bem-sucedidos: terminal (descarta cred, pede QR).
    const banN = this.deps.fakeConfig.ban_apos_n_envios;
    if (banN !== undefined && this.enviosOk >= banN) {
      this.dispararLoggedOut("terminal", "ban_apos_n_envios");
    }
    return ack;
  }

  async react(jid: Jid, messageId: MessageId, emoji: string): Promise<void> {
    this.chamadas.push({ acao: "react", jid, messageId, emoji });
  }

  async revoke(jid: Jid, messageId: MessageId): Promise<void> {
    // best-effort, só do "mesmo número".
    this.chamadas.push({ acao: "revoke", jid, messageId });
  }

  // ── DRIVERS de simulação (chamados pelo painel/endpoint dev/testes) ─────────

  /**
   * Simula um inbound de grupo. Se for fromMe (eco do nosso outbound), é
   * FILTRADO pelo echo-guard durável quando o messageId foi nosso — só o eco
   * dos NOSSOS ids é pulado; fromMe de terceiro/real passa.
   * Retorna true se o evento foi entregue aos hooks, false se barrado.
   */
  async simularInbound(
    evento: InboundEvento,
    opts: { fromMe?: boolean } = {},
  ): Promise<boolean> {
    if (opts.fromMe) {
      // `evento.message_id` é o brand Zod-inferido; `ehNosso` usa o brand manual
      // de ids.ts — mesmo string em runtime. Ponte na fronteira de ingestão.
      const nosso = await this.deps.echoGuard.ehNosso(
        this.deps.chip_id,
        evento.message_id as unknown as MessageId,
      );
      if (nosso) return false; // eco do nosso próprio outbound → descarta
    }
    this.emit(this.inboundHooks, evento);
    return true;
  }

  /** Simula recibos crus por-participante. */
  simularReceipts(evento: ReceiptsEvento): void {
    this.emit(this.receiptsHooks, evento);
  }

  /** Simula queda/desconexão de uma dada classe (transitória ou terminal). */
  simularQueda(classe: ClasseDesconexao, motivo?: string): void {
    this.dispararLoggedOut(classe, motivo);
  }

  // ── Internos ────────────────────────────────────────────────────────────────
  private dispararLoggedOut(classe: ClasseDesconexao, motivo?: string): void {
    this.aberto = false;
    if (classe === "terminal") this.terminouTerminal = true;
    this.emit(this.loggedOutHooks, { classe, motivo });
  }

  private erro(erro: SendErro, detalhe?: string): SendErroResultado {
    return { erro, detalhe };
  }

  private emit<E>(set: Set<Hook<E>>, e: E): void {
    for (const cb of set) cb(e);
  }
}
