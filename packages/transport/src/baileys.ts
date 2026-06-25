// BaileysTransport — implementação REAL sobre @whiskeysockets/baileys.
//
// Cumpre a interface Transport (@divulga/contracts) falando o protocolo
// WhatsApp-Web de verdade. REAL-ONLY: é a ÚNICA implementação do Transport.
// Transporte BURRO por número (1 chip = 1 número = 1
// socket): entrega mecanismos crus e nada de domínio. Toda a higiene anti-ban,
// a classificação de close em baldes, a ingestão filtrada na borda e o
// echo-guard durável vêm de integracao-zap.md.
//
// FRONTEIRA E2E: o que só dá pra confirmar com WhatsApp real (cobertura de
// recibo por-membro, os timestamps exatos do IUserReceipt, device_removed como
// 401, o conteúdo do upsert de grupo chegando ao handler) está marcado
// // VALIDAR-E2E — mas o CÓDIGO é real, não stub.

import {
  // `makeWASocket` é importado NOMEADO (não default): o default-export do
  // .d.ts do Baileys resolve como `typeof import(...)` sob NodeNext e perde a
  // assinatura de chamada — o barrel também o expõe como named.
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
  QrEvento,
  OpenEvento,
  LoggedOutEvento,
  GroupsEvento,
  GrupoDescoberto,
  MembrosDeltaEvento,
  InboundEvento,
  ReceiptsEvento,
  Recibo,
  SendAck,
  SendContent,
  SendErroResultado,
  SendErro,
  ClasseDesconexao,
  Unsubscribe,
  Jid,
  MessageId,
  ChipId,
  LeitorGrupoTransport,
  GrupoMetadata,
  GrupoLeituraErro,
  GrupoLeituraErroResultado,
} from "@divulga/contracts";

import type { EchoGuard } from "./echo-guard.js";

// ═══════════════════════════════════════════════════════════════════════════
// CONSTANTES anti-ban e de resiliência (integracao-zap.md §Sessão/§Resiliência).
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Versão WA-Web PINADA (constante conhecida-boa). É o fallback quando o
 * `fetchLatestBaileysVersion` da subida falha — NUNCA o fallback embutido da lib
 * em silêncio. Override por env `WA_VERSION="2,3000,0"`. (§Sessão "Versão pinada")
 * Upgrade é mudança revisada (sem caret no manifesto), não efeito de install.
 */
const WA_VERSION_PINADA: WAVersion = [2, 3000, 1023223821];

/** Idade-limite do anti-replay de ingestão: descarta msg > 90s do relógio do host. */
const ANTI_REPLAY_MAX_AGE_MS = 90_000;
/** Skew tolerado: aceita timestamp até alguns segundos no futuro (relógio adiantado). */
const ANTI_REPLAY_SKEW_FUTURO_MS = 5_000;
/** TTL do `seen` por-conexão (dedup nível-1): ≥ janela de dedupe do worker. */
const SEEN_TTL_MS = 10 * 60_000;
/** Backoff exponencial transitório — teto. */
const BACKOFF_TETO_MS = 60_000;
const BACKOFF_BASE_MS = 1_000;
/** Socket precisa ficar aberto este tempo p/ ZERAR o backoff (não a cada `open`). */
const STABLE_MS = 30_000;
/** Teto de reconexões consecutivas antes de ESTACIONAR o chip. */
const MAX_RECONEXOES = 8;
/** Reconexão pós-440 (connectionReplaced): no máximo 1×. */
const MAX_RECONEXOES_REPLACED = 1;
/** Keep-alive do socket (ms). */
const KEEP_ALIVE_MS = 30_000;

// ═══════════════════════════════════════════════════════════════════════════
// VERSÃO PINADA — buscada NO MÁXIMO 1× na subida do processo, com timeout e
// cache. Nunca um fetch ao vivo por socket dentro do connect() (bloquearia a
// tempestade de reconexão de N números num endpoint remoto, e trocaria a versão
// sob você entre reconexões). Falhou → constante pinada + ALERTA (não silêncio).
// ═══════════════════════════════════════════════════════════════════════════

let versaoCache: Promise<WAVersion> | null = null;

function versaoFromEnv(): WAVersion | null {
  const raw = process.env.WA_VERSION;
  if (!raw) return null;
  const partes = raw.split(",").map((s) => Number.parseInt(s.trim(), 10));
  if (partes.length === 3 && partes.every((n) => Number.isFinite(n))) {
    return [partes[0]!, partes[1]!, partes[2]!];
  }
  return null;
}

/** Resolve a versão WA-Web 1× por processo. Env > fetch (timeout) > constante pinada. */
function resolverVersaoWA(): Promise<WAVersion> {
  if (versaoCache) return versaoCache;
  versaoCache = (async (): Promise<WAVersion> => {
    const envV = versaoFromEnv();
    if (envV) return envV;
    try {
      const fetchP = fetchLatestBaileysVersion();
      const timeoutP = new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("fetchLatestBaileysVersion timeout")), 5_000),
      );
      const { version } = await Promise.race([fetchP, timeoutP]);
      return version;
    } catch (e) {
      // NUNCA aceita o fallback embutido em silêncio: loga/alerta e cai na pinada.
      console.warn(
        `[baileys] fetchLatestBaileysVersion falhou; usando versão pinada ${WA_VERSION_PINADA.join(".")}`,
        e,
      );
      return WA_VERSION_PINADA;
    }
  })();
  return versaoCache;
}

// Logger silent — sem ruído. §Sessão "logger silent". O `ILogger` do Baileys
// NÃO é re-exportado pelo barrel, então replicamos sua forma estruturalmente
// (level/child/trace/debug/info/warn/error); o `child` recursivo devolve a si.
interface LoggerLike {
  level: string;
  child(obj: Record<string, unknown>): LoggerLike;
  trace(...a: unknown[]): void;
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
}
const loggerSilent: LoggerLike = {
  level: "silent",
  child: () => loggerSilent,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Normaliza um timestamp do proto (number | Long | null) p/ number de segundos. */
function longParaNumero(v: number | { toString(): string } | null | undefined): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "number") return v;
  const n = Number(v.toString());
  return Number.isFinite(n) ? n : 0;
}

/**
 * Extrai a 1ª URL http(s) do texto (o link de produto/redirect do post) p/ o
 * `canonical-url` da prévia nativa. Sem link → undefined (texto puro). Função
 * pura, sem I/O — o transporte continua burro.
 */
export function primeiroLink(texto: string): string | undefined {
  const m = texto.match(/https?:\/\/[^\s]+/);
  return m ? m[0] : undefined;
}

/** Card da prévia nativa (WAUrlInfo manual). */
export interface ConteudoCardWA {
  text: string;
  linkPreview?:
    | {
        "canonical-url": string;
        "matched-text": string;
        title: string;
        description: string;
        // jpegThumbnail (Buffer) do WAUrlInfo do Baileys, quando a montagem/worker
        // já resolveu a thumb. O transporte só REPASSA o Buffer pronto — sem I/O.
        jpegThumbnail?: Buffer;
      }
    // HERO grande: o WAUrlInfo completo (com `highQualityThumbnail` = a
    // imageMessage da imagem CHEIA uploadada). Montado ASSÍNCRONO no envio
    // (upload), não em montarConteudoCard. (ver montarCardHero)
    | WAUrlInfo;
}

/**
 * Monta o conteúdo do CARD (PURO): texto + PRÉVIA NATIVA do link (link preview do
 * WhatsApp). Sem compositor de imagem (decisão do dono: prévia nativa, não hero).
 * Honra os controles da prévia (título/descrição/imagem ON/OFF) conforme o que a
 * montagem populou em `content.previa` (campo ausente = controle desligado).
 *
 * `jpegThumbnail` exige um Buffer; `previa.imagem` aqui é uma URL/ref OPACA
 * (post.ts §previa.imagem). O transporte é BURRO — NÃO faz I/O de rede p/ baixar
 * a imagem (anti-SSRF + anti-ban vivem na montagem). Quando a montagem passar a
 * gravar a thumbnail JÁ como Buffer/base64, ligar `jpegThumbnail` aqui. Por ora,
 * prévia nativa por metadados (title/description + canonical-url).
 *
 * // VALIDAR-E2E: shape exato do WAUrlInfo aceito pelo Baileys (canonical-url/
 * // matched-text/title/description) e se jpegThumbnail exige Buffer.
 */
export function montarConteudoCard(content: SendContent): ConteudoCardWA {
  const text = content.texto;
  const previa = content.previa;
  const url = primeiroLink(text);

  // Sem prévia configurada OU sem link no texto → texto puro (o WhatsApp ainda
  // pode desdobrar o link sozinho; não forçamos card; generateHighQualityLinkPreview
  // continua OFF por anti-ban, ver options do sendMessage).
  if (!url || !previa || (!previa.titulo && !previa.descricao && !previa.imagem)) {
    return { text };
  }

  // thumbnailJpeg vem JÁ pronta (worker compôs antes do envio). O WAUrlInfo do
  // Baileys aceita `jpegThumbnail: Buffer`; só anexa se houver — o transporte
  // continua burro (nenhum I/O de rede p/ baixar a imagem aqui).
  const thumb = previa.thumbnailJpeg;
  return {
    text,
    linkPreview: {
      "canonical-url": url,
      "matched-text": url,
      title: previa.titulo ?? "",
      description: previa.descricao ?? "",
      ...(thumb ? { jpegThumbnail: Buffer.from(thumb) } : {}),
    },
  };
}

/**
 * Monta o card com o HERO GRANDE (replica buildHeroLinkPreview do divulgador).
 * ASSÍNCRONO porque FAZ UPLOAD da imagem CHEIA (`previa.hero.imagem`) via
 * `waUploadToServer`: o `highQualityThumbnail` (a imageMessage da imagem cheia
 * uploadada, com width/height) é o que dispara o hero grande do WhatsApp. O
 * `matched-text` (o link) já aparece no corpo da mensagem (o texto tem o link).
 *
 * Devolve `null` quando NÃO há hero (sem link / sem prévia / sem previa.hero) —
 * o caller cai no fallback síncrono (montarConteudoCard, jpegThumbnail/nada).
 */
export async function montarCardHero(
  content: SendContent,
  upload: WAMediaUploadFunction,
): Promise<ConteudoCardWA | null> {
  const text = content.texto;
  const previa = content.previa;
  const url = primeiroLink(text);
  const hero = previa?.hero;
  if (!url || !previa || !hero) return null;

  // Upload da imagem CHEIA → imageMessage (mediaTypeOverride "thumbnail-link"),
  // EXATO como buildHeroLinkPreview. width/height vêm do worker (sharp.metadata).
  const prepared = await prepareWAMessageMedia(
    { image: Buffer.from(hero.imagem), jpegThumbnail: Buffer.from(hero.thumb) } as never,
    { upload, mediaTypeOverride: "thumbnail-link" } as never,
  );
  const img = prepared.imageMessage;
  if (!img) return null;
  img.width = hero.largura;
  img.height = hero.altura;

  const linkPreview: WAUrlInfo = {
    "canonical-url": url,
    "matched-text": url,
    // title=" " (espaço) esconde a barra de texto (hero puro); com título mostra o nome.
    title: previa.titulo ?? " ",
    ...(previa.descricao ? { description: previa.descricao } : {}),
    jpegThumbnail: Buffer.from(hero.thumb),
    highQualityThumbnail: img,
  };
  return { text, linkPreview };
}

// ── LEITURAS DE GRUPO (A17) — núcleo PURO p/ testar sem socket. ───────────────

/** Participante mínimo (subset de GroupParticipant) p/ derivar souAdmin. */
export interface ParticipanteAdmin {
  id: string;
  admin?: "admin" | "superadmin" | null;
}

/**
 * souAdmin = ESTE número (`meuId`) está nos participantes como admin/superadmin.
 * Robusto (independe de flag persistido). `null`/ausente meuId → false (sem como
 * casar). // WIRE-PROD: revalidar o shape de `admin` na versão pinada do Baileys.
 */
export function derivarSouAdmin(
  participantes: ParticipanteAdmin[],
  meuId: string | undefined,
  mesmoUsuario: (a: string, b: string) => boolean,
): boolean {
  if (!meuId) return false;
  const eu = participantes.find((p) => mesmoUsuario(p.id, meuId));
  return eu?.admin === "admin" || eu?.admin === "superadmin";
}

/**
 * Classifica a falha do groupInviteCode: not-authorized/forbidden/admin → NotAdmin
 * (este chip não serve); o resto → ReadFailed. // WIRE-PROD: confirmar a string
 * exata do not-authorized na versão pinada.
 */
export function classificarErroConvite(msg: string): GrupoLeituraErro {
  return /not.*authoriz|forbidden|403|admin/i.test(msg) ? "NotAdmin" : "ReadFailed";
}

// ═══════════════════════════════════════════════════════════════════════════
// TtlSet — conjunto em memória com expiração por entrada (o `seen` por-conexão).
// ═══════════════════════════════════════════════════════════════════════════
class TtlSet {
  private readonly mapa = new Map<string, number>();
  constructor(private readonly ttlMs: number) {}

  /** Adiciona com expiração `agora+ttl`. Retorna false se já estava presente (vivo). */
  add(chave: string): boolean {
    const agora = Date.now();
    const exp = this.mapa.get(chave);
    if (exp !== undefined && exp > agora) return false;
    this.mapa.set(chave, agora + this.ttlMs);
    this.varrer(agora);
    return true;
  }

  private varrer(agora: number): void {
    for (const [k, exp] of this.mapa) {
      if (exp <= agora) this.mapa.delete(k);
    }
  }

  limpar(): void {
    this.mapa.clear();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// AUTH STATE — reconstrói o `{creds, keys}` do Baileys a partir do blob opaco
// devolvido pela AuthStore (cripto AES-256-GCM + PG ficam FORA do transporte).
//
// A AuthStore entrega/recebe o blob `{creds, keys}` JÁ serializado por
// BufferJSON (Buffers preservados — ver @divulga/crypto buffer-json). Aqui
// montamos o `AuthenticationState` que o makeWASocket espera:
//  - creds: AuthenticationCreds (fresh = initAuthCreds() no pareamento)
//  - keys : SignalKeyStore sobre o mapa persistido, acelerado por
//           makeCacheableSignalKeyStore (hot-path Signal).
// `saveCreds` é chamado no `creds.update`; toda mutação de keys também persiste.
// ═══════════════════════════════════════════════════════════════════════════

interface BlobAuth {
  creds: AuthenticationCreds;
  keys: Record<string, Record<string, unknown>>;
}

/**
 * Constrói o AuthenticationState + o `saveCreds` a partir do que a AuthStore
 * carregou. Re-serializa via BufferJSON em cada persist (o blob que a AuthStore
 * cifra é o mesmo formato que o Baileys produz — round-trip seguro de Buffers).
 */
async function montarAuthState(authStore: AuthStore): Promise<{
  state: AuthenticationState;
  salvar: () => Promise<void>;
}> {
  const carregado = (await authStore.loadAuth()) as BlobAuth | null;

  // Round-trip por BufferJSON: garante que os Buffers das chaves Signal cheguem
  // como Buffer (e não como objeto de índices) ao key store, independentemente
  // de como a AuthStore serializou o blob.
  const creds: AuthenticationCreds = carregado?.creds
    ? JSON.parse(JSON.stringify(carregado.creds, BufferJSON.replacer), BufferJSON.reviver)
    : initAuthCreds();

  const keysData: Record<string, Record<string, unknown>> = carregado?.keys
    ? JSON.parse(JSON.stringify(carregado.keys, BufferJSON.replacer), BufferJSON.reviver)
    : {};

  const persistirBlob = async (): Promise<void> => {
    // Reserializa pro mesmo formato BufferJSON e entrega o blob opaco à AuthStore
    // (que cifra com AES-256-GCM + key_id e grava). O transporte ignora a cripto.
    const blob: BlobAuth = JSON.parse(
      JSON.stringify({ creds, keys: keysData }, BufferJSON.replacer),
      BufferJSON.reviver,
    );
    await authStore.saveAuth(blob);
  };

  // Key store CRU sobre o mapa persistido. Tipado com `unknown` por dentro
  // (o índice por união de `SignalDataTypeMap` não estreita em modo estrito) e
  // exposto como SignalKeyStore na fronteira — o makeCacheableSignalKeyStore o
  // acelera (cache do hot-path Signal). Mesma forma da auth-utils da lib.
  // Construído sem anotação e CASTado p/ SignalKeyStore na fronteira: o
  // get<T>(type,ids) genérico do store indexa SignalDataTypeMap por união e não
  // estreita em modo estrito — a impl trafega `unknown` por dentro (idêntico ao
  // useMultiFileAuthState da própria lib). O cache do hot-path Signal é aplicado
  // por makeCacheableSignalKeyStore por cima.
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
        const entradas = (data as Record<string, Record<string, unknown> | undefined>)[type];
        if (!entradas) continue;
        const bucket = (keysData[type] ??= {});
        for (const id of Object.keys(entradas)) {
          const v = entradas[id];
          if (v === null || v === undefined) delete bucket[id];
          else bucket[id] = v;
        }
      }
      // Toda mutação de keys persiste o blob (durabilidade do hot-path Signal).
      await persistirBlob();
    },
  } as unknown as SignalKeyStore;

  const state: AuthenticationState = {
    creds,
    keys: makeCacheableSignalKeyStore(rawKeyStore, loggerSilent),
  };

  return { state, salvar: persistirBlob };
}

// ═══════════════════════════════════════════════════════════════════════════
// CLASSIFICAÇÃO DE CLOSE EM BALDES (integracao-zap.md §Resiliência & ban).
//   terminal    — loggedOut(401)/forbidden(403)/device_removed/conflict
//   replaced    — connectionReplaced(440): reconecta no máx 1×
//   restart     — restartRequired(515): reconecta já
//   transitorio — 408/428/503; badSession(500)=re-auth: backoff exp + jitter
// ═══════════════════════════════════════════════════════════════════════════
function classificarClose(statusCode: number | undefined): ClasseDesconexao {
  switch (statusCode) {
    case DisconnectReason.loggedOut: // 401
    case DisconnectReason.forbidden: // 403
    case 401: // device_removed/conflict como stream:error 401 // VALIDAR-E2E
      return "terminal";
    case DisconnectReason.connectionReplaced: // 440
      return "replaced";
    case DisconnectReason.restartRequired: // 515
      return "restart";
    case DisconnectReason.badSession: // 500 — re-auth, mas reconecta (transitório)
    case DisconnectReason.connectionClosed: // 428
    case DisconnectReason.connectionLost: // 408
    case DisconnectReason.timedOut: // 408
    case DisconnectReason.unavailableService: // 503
    default:
      return "transitorio";
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Registro de hooks (mesma mecânica do Fake).
// ═══════════════════════════════════════════════════════════════════════════
type Hook<E> = (e: E) => void;
function registrar<E>(set: Set<Hook<E>>, cb: Hook<E>): Unsubscribe {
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

export class BaileysTransport implements Transport, LeitorGrupoTransport {
  readonly kind = "baileys" as const;

  private readonly qrHooks = new Set<Hook<QrEvento>>();
  private readonly openHooks = new Set<Hook<OpenEvento>>();
  private readonly loggedOutHooks = new Set<Hook<LoggedOutEvento>>();
  private readonly groupsHooks = new Set<Hook<GroupsEvento>>();
  private readonly membrosDeltaHooks = new Set<Hook<MembrosDeltaEvento>>();
  private readonly inboundHooks = new Set<Hook<InboundEvento>>();
  private readonly receiptsHooks = new Set<Hook<ReceiptsEvento>>();

  private readonly deps: BaileysTransportDeps;

  private sock: WASocket | null = null;
  private salvarAuth: (() => Promise<void>) | null = null;

  /** Estado do socket: só `send` com aberto. */
  private aberto = false;
  /** Terminal classificado → para de aceitar saveAuth e nunca reconecta. */
  private terminouTerminal = false;
  /** destroy() pedido — para o loop de reconexão. */
  private parado = false;

  /** Dedup nível-1 por-conexão (some no reconnect). */
  private seen = new TtlSet(SEEN_TTL_MS);

  /** Backoff/reconexão. */
  private reconexoesConsecutivas = 0;
  private reconexoesReplaced = 0;
  private abertoDesde = 0;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: BaileysTransportDeps) {
    this.deps = deps;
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
  onMembrosDelta(cb: Hook<MembrosDeltaEvento>): Unsubscribe {
    return registrar(this.membrosDeltaHooks, cb);
  }
  onInbound(cb: Hook<InboundEvento>): Unsubscribe {
    return registrar(this.inboundHooks, cb);
  }
  onReceipts(cb: Hook<ReceiptsEvento>): Unsubscribe {
    return registrar(this.receiptsHooks, cb);
  }

  // ── Ciclo de vida ───────────────────────────────────────────────────────────
  async connect(): Promise<void> {
    // Vida do socket amarrada ao lease (single-owner por número): sem lease, não
    // abre — senão dois sockets nas mesmas creds brigam (440 em loop).
    if (!(await this.deps.leaseGuard())) return;
    if (this.parado || this.terminouTerminal) return;
    await this.abrirSocket();
  }

  private async abrirSocket(): Promise<void> {
    // Listeners do socket morto são removidos ANTES de abrir o novo (um listener
    // stale dispararia contra a conexão nova). §Resiliência.
    this.desmontarSocket();

    const { state, salvar } = await montarAuthState(this.deps.authStore);
    this.salvarAuth = salvar;
    const version = await resolverVersaoWA();

    // ── CONFIG ANTI-BAN, fixa por chip e imutável entre reconexões. ──────────
    // (integracao-zap.md §Sessão "Config anti-ban")
    const sock = makeWASocket({
      version, // versão pinada, resolvida 1× na subida
      // cacheable key store já aplicado em montarAuthState (hot-path Signal).
      auth: state,
      browser: Browsers.ubuntu("Chrome"), // fingerprint estável Ubuntu/Chrome
      markOnlineOnConnect: false, // não fica "online" (WA pararia de notificar o dono)
      syncFullHistory: false, // não puxa histórico completo
      shouldSyncHistoryMessage: () => false, // idem, por mensagem
      generateHighQualityLinkPreview: false, // sem preview pesado
      keepAliveIntervalMs: KEEP_ALIVE_MS, // keep-alive
      retryRequestDelayMs: 1_000, // retry de request
      logger: loggerSilent,
    });
    this.sock = sock;

    // saveCreds no creds.update (e em toda mutação de keys, via key store acima).
    sock.ev.on("creds.update", () => {
      if (this.terminouTerminal) return; // terminal: deixa de aceitar saveAuth
      void salvar();
    });

    this.montarHandlers(sock);
  }

  private desmontarSocket(): void {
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
      } catch {
        // best-effort
      }
      this.sock = null;
    }
    this.aberto = false;
  }

  async logout(): Promise<void> {
    // Desloga no wire (descarta a sessão) e marca terminal localmente.
    try {
      await this.sock?.logout();
    } catch {
      // best-effort — pode já estar morto.
    }
    this.terminouTerminal = true;
    this.desmontarSocket();
  }

  async destroy(): Promise<void> {
    // Perda de lease → stop IMEDIATO (fecha o socket), sem esperar próximo tick.
    this.parado = true;
    try {
      this.sock?.end(undefined);
    } catch {
      // best-effort
    }
    this.desmontarSocket();
    this.seen.limpar();
  }

  // ── HANDLERS dos eventos do socket ──────────────────────────────────────────
  private montarHandlers(sock: WASocket): void {
    sock.ev.on("connection.update", (u) => {
      void this.aoConnectionUpdate(u);
    });
    sock.ev.on("messages.upsert", (m) => {
      this.aoMessagesUpsert(m);
    });
    // Recibos chegam por message-receipt.update (por-participante em grupo) e,
    // como redundância, por messages.update (status agregado). §Receipts.
    sock.ev.on("message-receipt.update", (atts) => {
      this.aoReceiptUpdate(atts);
    });
    sock.ev.on("messages.update", (ups) => {
      this.aoMessagesUpdate(ups);
    });
    // group-participants.update — PUSH (zero query). Variação de membros do grupo.
    sock.ev.on("group-participants.update", (u) => {
      this.aoMembrosUpdate(u);
    });
  }

  // Entrar/sair de membro → delta +N/-N. promote/demote/modify não mexem no count.
  // NÃO traz total absoluto (só o delta) — o absoluto vem do discovery/reconcile.
  private aoMembrosUpdate(u: {
    id: string;
    author?: string;
    participants: string[];
    action?: string;
  }): void {
    const n = Array.isArray(u.participants) ? u.participants.length : 0;
    const delta = u.action === "add" ? n : u.action === "remove" ? -n : 0;
    if (delta === 0) return;
    this.emit(this.membrosDeltaHooks, {
      jid: u.id as MembrosDeltaEvento["jid"],
      autor: u.author ?? "",
      participantes: u.participants.map((p) => jidNormalizedUser(p)),
      delta,
    } satisfies MembrosDeltaEvento);
  }

  // connection.update → onQr / onOpen / onLoggedOut + baldes de reconexão.
  private async aoConnectionUpdate(u: Partial<ConnectionState>): Promise<void> {
    const { connection, lastDisconnect, qr } = u;

    // QR cru pro front pintar (pareamento fresco).
    if (qr) {
      this.emit(this.qrHooks, { qr } satisfies QrEvento);
    }

    if (connection === "open") {
      this.aberto = true;
      this.reconexoesReplaced = 0;
      this.abertoDesde = Date.now();
      // Backoff só zera após STABLE_MS de socket aberto — não a cada `open`
      // (senão um loop connect→sync→drop martela reconexões). §Resiliência.
      if (this.stableTimer) clearTimeout(this.stableTimer);
      this.stableTimer = setTimeout(() => {
        this.reconexoesConsecutivas = 0;
      }, STABLE_MS);

      // onOpen com o telefone do me.id (normalizado, sem sufixo de device).
      const meId = this.sock?.user?.id;
      const telefone = meId ? jidNormalizedUser(meId).split("@")[0] ?? meId : "";
      this.emit(this.openHooks, { telefone } satisfies OpenEvento);

      // Discovery no open — snapshot de membership {jid, subject}[].
      void this.descobrirGrupos();
      return;
    }

    if (connection === "close") {
      this.aberto = false;
      const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })
        ?.output?.statusCode;
      const classe = classificarClose(statusCode);
      await this.tratarClose(classe, statusCode, lastDisconnect?.error?.message);
    }
  }

  private async tratarClose(
    classe: ClasseDesconexao,
    statusCode: number | undefined,
    motivo: string | undefined,
  ): Promise<void> {
    if (this.parado) return; // destroy() em andamento — não reconecta.

    // ── TERMINAL ──────────────────────────────────────────────────────────────
    // 401/403/device_removed: NÃO reconecta (reconectar conta banida acelera o
    // ban). Para de aceitar saveAuth, fecha, remove listeners e SÓ ENTÃO o
    // consumidor descarta a cred (serializado — nenhum saveAuth em voo regrava).
    if (classe === "terminal") {
      this.terminouTerminal = true;
      this.desmontarSocket();
      this.emit(this.loggedOutHooks, {
        classe,
        status_code: statusCode,
        motivo,
      } satisfies LoggedOutEvento);
      return;
    }

    // Teto de reconexões consecutivas → ESTACIONA o chip e alerta (não fica
    // batendo no teto pra sempre). Reusa o canal loggedOut (estado de sessão).
    if (this.reconexoesConsecutivas >= MAX_RECONEXOES) {
      console.warn(`[baileys] chip ${this.deps.chip_id} estacionado: teto de reconexões`);
      this.desmontarSocket();
      this.emit(this.loggedOutHooks, {
        classe: "transitorio",
        status_code: statusCode,
        motivo: "teto_reconexoes_estacionado",
      } satisfies LoggedOutEvento);
      return;
    }

    // ── REPLACED (440) ─────────────────────────────────────────────────────────
    // Reconecta no MÁXIMO 1×; em loop é bug de orquestração (resolve no lease) e
    // vira ALARME, não reconexão eterna.
    if (classe === "replaced") {
      if (this.reconexoesReplaced >= MAX_RECONEXOES_REPLACED) {
        console.warn(`[baileys] chip ${this.deps.chip_id} 440 em loop — ALARME (lease)`);
        this.desmontarSocket();
        this.emit(this.loggedOutHooks, {
          classe: "replaced",
          status_code: statusCode,
          motivo: "connectionReplaced_loop",
        } satisfies LoggedOutEvento);
        return;
      }
      this.reconexoesReplaced += 1;
      await this.reconectarSeDono(0);
      return;
    }

    // ── RESTART (515) ───────────────────────────────────────────────────────────
    // restartRequired pós-pareamento: reconecta JÁ (handshake normal), sem backoff.
    if (classe === "restart") {
      await this.reconectarSeDono(0);
      return;
    }

    // ── TRANSITÓRIO ─────────────────────────────────────────────────────────────
    // 408/428/503/500: backoff exponencial (teto 60s) + jitter.
    this.reconexoesConsecutivas += 1;
    const exp = Math.min(
      BACKOFF_TETO_MS,
      BACKOFF_BASE_MS * 2 ** (this.reconexoesConsecutivas - 1),
    );
    const jitter = Math.floor(Math.random() * Math.min(exp, 1_000));
    await this.reconectarSeDono(exp + jitter);
  }

  /**
   * Reconecta após `delayMs`, mas só se AINDA somos donos do número (lease vivo).
   * A janela "lease expirado, socket ainda vivo" tem que ser ~0: revalida o lease
   * imediatamente antes de reabrir.
   */
  private async reconectarSeDono(delayMs: number): Promise<void> {
    if (delayMs > 0) {
      await new Promise<void>((r) => setTimeout(r, delayMs));
    }
    if (this.parado || this.terminouTerminal) return;
    if (!(await this.deps.leaseGuard())) {
      // Perdeu o lease → runner solto (socket fechado), não reabre.
      this.desmontarSocket();
      return;
    }
    await this.abrirSocket();
  }

  // Discovery — groupFetchAllParticipating no open. §Discovery.
  private async descobrirGrupos(): Promise<void> {
    try {
      const grupos = await this.lerGruposParticipando();
      this.emit(this.groupsHooks, grupos satisfies GroupsEvento);
    } catch (e) {
      // Membership é snapshot best-effort; falha de discovery não derruba o socket.
      // (lerGruposParticipando LANÇA se o socket não respondeu → NÃO emite snapshot
      // vazio, senão o reaper a jusante zeraria a cobertura por engano.)
      console.warn(`[baileys] groupFetchAllParticipating falhou (${this.deps.chip_id})`, e);
    }
  }

  // Snapshot COMPLETO dos grupos onde o chip participa (1 chamada, com size).
  // Público p/ o botão "Atualizar" e o reconcile: o caller faz set-difference
  // contra o banco (ausência aqui = o chip saiu do grupo). LANÇA se o socket não
  // respondeu (mapa nulo) — para o caller NUNCA tratar falha como "0 grupos".
  async lerGruposParticipando(): Promise<GroupsEvento> {
    const mapa = await this.sock?.groupFetchAllParticipating();
    if (!mapa) throw new Error("groupFetchAllParticipating: socket indisponível");
    return Object.values(mapa).map((g) => {
      // Normaliza o id (colapsa sufixo de device) ANTES do hash, p/ a mesma
      // pessoa não virar 2 hashes. (NÃO resolve lid↔telefone — ver §multi-chip.)
      const participantes = Array.isArray(g.participants)
        ? g.participants.map((p) => jidNormalizedUser(p.id))
        : [];
      return {
        jid: g.id as GrupoDescoberto["jid"],
        subject: g.subject ?? "",
        membros: g.size ?? participantes.length,
        participantes,
      };
    });
  }

  // ── INGESTÃO — messages.upsert filtrado em camadas. §Ingestão. ───────────────
  private aoMessagesUpsert(m: { messages: WAMessage[]; type: MessageUpsertType }): void {
    // Só type notify/append (history NUNCA).
    if (m.type !== "notify" && m.type !== "append") return;

    const agora = Date.now();
    for (const msg of m.messages) {
      void this.processarInbound(msg, agora);
    }
  }

  private async processarInbound(msg: WAMessage, agora: number): Promise<void> {
    const key = msg.key;
    const groupJid = key.remoteJid ?? undefined;
    // Só grupo (@g.us).
    if (!groupJid || !isJidGroup(groupJid)) return;

    const messageId = key.id;
    if (!messageId) return;

    // Exige texto (extrai de conversation / extendedTextMessage).
    const text = this.extrairTexto(msg);
    if (!text) return;

    // Anti-replay: descarta sem timestamp ou idade >90s CONTRA O RELÓGIO DO HOST
    // (não o timestamp do remetente). Tolera skew (até alguns s no futuro). O
    // descarte por idade é LOGADO, nunca silencioso.
    const tsSec = longParaNumero(msg.messageTimestamp);
    if (!tsSec) {
      console.warn(`[baileys] inbound sem timestamp descartado (${groupJid}/${messageId})`);
      return;
    }
    const idadeMs = agora - tsSec * 1000;
    if (idadeMs > ANTI_REPLAY_MAX_AGE_MS) {
      console.warn(
        `[baileys] inbound replay descartado idade=${idadeMs}ms (${groupJid}/${messageId})`,
      );
      return;
    }
    if (idadeMs < -ANTI_REPLAY_SKEW_FUTURO_MS) {
      console.warn(
        `[baileys] inbound futuro além do skew descartado (${groupJid}/${messageId})`,
      );
      return;
    }

    // Echo-guard: pula ids que NÓS enviamos (fromMe ainda dispara — o número
    // conectado é o mesmo que cola os links; não dá pra ignorar fromMe em bloco,
    // só o eco dos NOSSOS ids). Consulta o substrato DURÁVEL (sobrevive a restart).
    if (key.fromMe) {
      const nosso = await this.deps.echoGuard.ehNosso(
        this.deps.chip_id,
        messageId as MessageId,
      );
      if (nosso) return; // eco do nosso próprio outbound → descarta
    }

    // Dedup nível-1 por-conexão: `seen` TtlSet (some no reconnect/restart, não
    // enxerga outros sockets). O dedup durável cross-chip fica A JUSANTE.
    if (!this.seen.add(`${groupJid} ${messageId}`)) return;

    this.emit(this.inboundHooks, {
      group_jid: groupJid as InboundEvento["group_jid"],
      message_id: messageId as unknown as InboundEvento["message_id"],
      text,
      key, // WAMessageKey crua (opaca aqui; usada p/ react/revoke a jusante)
    } satisfies InboundEvento);
  }

  private extrairTexto(msg: WAMessage): string | null {
    const c = msg.message;
    if (!c) return null;
    if (typeof c.conversation === "string" && c.conversation) return c.conversation;
    const ext = c.extendedTextMessage?.text;
    if (typeof ext === "string" && ext) return ext;
    // Caption de mídia também conta como texto de grupo.
    const cap =
      c.imageMessage?.caption ?? c.videoMessage?.caption ?? c.documentMessage?.caption;
    if (typeof cap === "string" && cap) return cap;
    return null;
  }

  // ── RECIBOS — message-receipt.update por-participante em grupo. §Receipts. ────
  // userJid é um LID (pseudônimo estável por pessoa, não o telefone). Sai CRU;
  // o transporte NÃO calcula taxa nem alcance.
  private aoReceiptUpdate(
    atts: BaileysEventMap["message-receipt.update"],
  ): void {
    const recibos: Recibo[] = [];
    for (const att of atts) {
      const messageId = att.key.id;
      if (!messageId) continue;
      const r = att.receipt;
      // // VALIDAR-E2E: os campos exatos do IUserReceipt (receiptTimestamp/
      // readTimestamp/playedTimestamp) foram inferidos de uso real, não validados
      // contra o proto da versão fixada.
      const userJid = r.userJid;
      if (!userJid) continue;
      const delivered = longParaNumero(r.receiptTimestamp);
      const read = longParaNumero(r.readTimestamp);
      recibos.push({
        message_id: messageId as unknown as Recibo["message_id"],
        user_jid: userJid, // LID
        delivered_at: delivered ? new Date(delivered * 1000) : undefined,
        read_at: read ? new Date(read * 1000) : undefined,
      });
    }
    if (recibos.length > 0) {
      this.emit(this.receiptsHooks, recibos satisfies ReceiptsEvento);
    }
  }

  // messages.update — recibos agregados via update.status (redundância best-effort).
  private aoMessagesUpdate(
    ups: BaileysEventMap["messages.update"],
  ): void {
    const recibos: Recibo[] = [];
    for (const u of ups) {
      const messageId = u.key.id;
      if (!messageId || !u.key.remoteJid || !isJidGroup(u.key.remoteJid)) continue;
      const status = u.update.status;
      // status DELIVERY_ACK(3)/READ(4) — sinal agregado, sem userJid por-membro.
      if (status === undefined) continue;
      const agora = new Date();
      const READ = proto.WebMessageInfo.Status.READ;
      const DELIVERY = proto.WebMessageInfo.Status.DELIVERY_ACK;
      if (status === READ || status === DELIVERY) {
        recibos.push({
          message_id: messageId as unknown as Recibo["message_id"],
          // Sem userJid por-membro neste canal; emite o agregado com LID vazio
          // marcado — atribuição/interpretação é a jusante. // VALIDAR-E2E
          user_jid: "",
          delivered_at: agora,
          read_at: status === READ ? agora : undefined,
        });
      }
    }
    if (recibos.length > 0) {
      this.emit(this.receiptsHooks, recibos satisfies ReceiptsEvento);
    }
  }

  // ── ENVIO (idempotente). §Envio. ─────────────────────────────────────────────
  async send(
    jid: Jid,
    content: SendContent,
    messageId: MessageId,
  ): Promise<SendAck> {
    // Socket indisponível → erro SÍNCRONO distinto (NotConnected), sem ack, sem
    // consumir, sem enfileirar por dentro. A delivery fica na fila pra retry.
    if (!this.aberto || !this.sock || this.terminouTerminal) {
      throw this.erro("NotConnected", "socket não está open");
    }

    // Echo-guard durável ANTES do wire (NUNCA após o ack): o inbound fromMe do
    // nosso próprio envio pode voltar antes do ack, e o guard precisa já ter o id.
    // Idempotente por messageId (reenvio reusa o mesmo id).
    await this.deps.echoGuard.registrar(this.deps.chip_id, messageId);

    // Jitter anti-ban entre envios — RESPEITADO conforme a config recebida, nunca
    // inventado. (jitter_min/max vêm de fora.)
    await this.aplicarJitter();

    const mensagem = await this.montarConteudoWA(content);

    try {
      // messageId DETERMINÍSTICO como key da mensagem no wire → o WhatsApp
      // deduplica por messageId (reenvio do mesmo pedido não duplica no grupo).
      const resultado = await this.sock.sendMessage(jid, mensagem, {
        messageId: messageId as string,
      });
      // Devolve o ack cru ("aceito"). Idempotente por messageId — o transporte
      // NÃO distingue "deduplicado pelo WhatsApp" de "entregue agora".
      void resultado;
      return {
        message_id: messageId as unknown as SendAck["message_id"],
        aceito_em: new Date(),
      };
    } catch (e) {
      // Send a grupo do qual o número saiu (após o snapshot): o sendMessage falha
      // e devolvemos o erro CRU — não reconciliamos membership por dentro.
      const msg = e instanceof Error ? e.message : String(e);
      const erro: SendErro = /not.*participant|not.*in.*group|forbidden/i.test(msg)
        ? "NotParticipant"
        : "SendFailed";
      throw this.erro(erro, msg);
    }
  }

  /**
   * `waUploadToServer` do sock — upload de mídia ao servidor WhatsApp. Usado
   * pelo caminho do HERO (prepareWAMessageMedia da imagem cheia). Throw se não
   * houver socket (o `send` só chega aqui com socket aberto).
   */
  private get waUploadToServer(): WAMediaUploadFunction {
    if (!this.sock) throw this.erro("NotConnected", "socket não está open (waUploadToServer)");
    return this.sock.waUploadToServer;
  }

  /**
   * Traduz o SendContent (post renderizado) p/ o AnyMessageContent do Baileys.
   * ASSÍNCRONO: o caminho do CARD pode subir o HERO (upload) antes de montar o
   * linkPreview. Mídia e card-sem-hero não tocam a rede aqui.
   */
  private async montarConteudoWA(
    content: SendContent,
  ): Promise<Parameters<WASocket["sendMessage"]>[1]> {
    if (content.tipo === "midia" && content.midia) {
      const md = content.midia;
      const caption = content.texto || md.caption;
      // ref é uma URL/handle opaco — Baileys baixa de URL (saída pelo IP do host;
      // proxy por sessão é Direção, ainda não no código). // VALIDAR-E2E
      const url = { url: md.ref };
      if (md.tipo === "imagem") {
        return { image: url, caption, mimetype: md.mimetype };
      }
      if (md.tipo === "video") {
        return { video: url, caption, mimetype: md.mimetype };
      }
      return { document: url, caption, mimetype: md.mimetype ?? "application/octet-stream" };
    }
    // Card: texto + PRÉVIA NATIVA do link. Quando o worker resolveu o HERO
    // (previa.hero), faz o UPLOAD da imagem cheia e monta o WAUrlInfo com
    // `highQualityThumbnail` (hero GRANDE). Sem hero (só thumbnailJpeg/nada), cai
    // no fallback PURO (montarConteudoCard) — preview pequeno, testável sem socket.
    const cardHero = await montarCardHero(content, this.waUploadToServer);
    const card = cardHero ?? montarConteudoCard(content);
    return card as Parameters<WASocket["sendMessage"]>[1];
  }

  private async aplicarJitter(): Promise<void> {
    const { jitter_min_ms, jitter_max_ms } = this.deps.config;
    if (jitter_max_ms <= 0) return;
    const lo = Math.min(jitter_min_ms, jitter_max_ms);
    const hi = Math.max(jitter_min_ms, jitter_max_ms);
    const espera = lo + Math.floor(Math.random() * (hi - lo + 1));
    if (espera > 0) await new Promise<void>((r) => setTimeout(r, espera));
  }

  // ── REACT — ingestão (⌛→✅/⚠️/❌). Best-effort. ───────────────────────────────
  async react(
    jid: Jid,
    messageId: MessageId,
    emoji: string,
    chaveOriginal?: unknown,
  ): Promise<void> {
    if (!this.aberto || !this.sock) return; // best-effort
    try {
      // Reagir exige a key EXATA da mensagem-alvo. Usa a key ORIGINAL inteira (do
      // inbound/`campanha_link_status.key`) quando vier — ela traz `fromMe` E
      // `participant` corretos. A msg do PRÓPRIO dono em grupo (postada por outro
      // device do mesmo número) é `fromMe:true`; o WhatsApp WEB é estrito e NÃO
      // casa a mensagem com `fromMe` errado → react invisível na web (o celular
      // tolera). Fallback (sem key): reconstrói o mínimo p/ inbound de terceiro.
      const ko = chaveOriginal as WAMessageKey | null | undefined;
      const key: WAMessageKey =
        ko && ko.id ? ko : { remoteJid: jid, id: messageId as string, fromMe: false };
      await this.sock.sendMessage(jid, { react: { text: emoji, key } });
    } catch (e) {
      // best-effort — não propaga, mas LOGA (antes era catch silencioso → falha invisível).
      console.warn(
        `[baileys] react falhou em ${jid}/${messageId as string}:`,
        (e as Error)?.message ?? e,
      );
    }
  }

  // ── REVOKE — "apagar para todos". Best-effort, só o número que enviou. §Envio. ─
  async revoke(jid: Jid, messageId: MessageId): Promise<void> {
    if (!this.aberto || !this.sock) return; // best-effort
    try {
      // fromMe:true — só o número que enviou consegue, dentro da janela de revoke.
      const key: WAMessageKey = { remoteJid: jid, id: messageId as string, fromMe: true };
      await this.sock.sendMessage(jid, { delete: key });
    } catch {
      // best-effort — devolve "o que não deu pra apagar" silenciosamente (void).
    }
  }

  // ── LEITURAS DE GRUPO (A17) — port LeitorGrupoTransport p/ o roteador-de-convite.
  //    Só fazem sentido p/ um chip ADMIN do grupo; chip não-admin é rejeitado pelo
  //    próprio Baileys (groupInviteCode) e o chamador (worker) o trata como
  //    inelegível. Espelham o guard de socket-aberto do `send`. ──────────────────
  async lerMetadataGrupo(jid: Jid): Promise<GrupoMetadata> {
    if (!this.aberto || !this.sock || this.terminouTerminal) {
      throw this.erroLeitura("NotConnected", "socket não está open");
    }
    let md: Awaited<ReturnType<WASocket["groupMetadata"]>>;
    try {
      md = await this.sock.groupMetadata(jid as string);
    } catch (e) {
      throw this.erroLeitura("ReadFailed", e instanceof Error ? e.message : String(e));
    }
    // souAdmin pela própria lista de participantes (independe do flag persistido).
    // `admin` é "admin" | "superadmin" | null na versão pinada. // WIRE-PROD: revalidar
    // o shape contra a versão pinada da lib (mesma ressalva de integracao-zap.md §Gaps).
    const souAdmin = derivarSouAdmin(
      md.participants,
      this.sock.user?.id,
      areJidsSameUser,
    );
    return {
      jid,
      membros: md.participants.length,
      souAdmin,
      somenteAdmin: md.announce === true,
    };
  }

  async lerCodigoConvite(jid: Jid): Promise<string> {
    if (!this.aberto || !this.sock || this.terminouTerminal) {
      throw this.erroLeitura("NotConnected", "socket não está open");
    }
    // groupInviteCode SÓ funciona p/ admin — Baileys rejeita p/ não-admin (403/
    // "not-authorized"). Mapeamos esse caso p/ NotAdmin; o chamador trata como
    // "este chip não serve" e tenta o próximo candidato. // WIRE-PROD: confirmar a
    // string de erro do not-authorized na versão pinada.
    let code: string | undefined;
    try {
      code = await this.sock.groupInviteCode(jid as string);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw this.erroLeitura(classificarErroConvite(msg), msg);
    }
    if (!code) throw this.erroLeitura("SemCodigo", "groupInviteCode vazio");
    return code;
  }

  // ── Internos ─────────────────────────────────────────────────────────────────
  private erro(erro: SendErro, detalhe?: string): SendErroResultado {
    return { erro, detalhe };
  }

  private erroLeitura(
    erro: GrupoLeituraErro,
    detalhe?: string,
  ): GrupoLeituraErroResultado {
    return { erro, detalhe };
  }

  private emit<E>(set: Set<Hook<E>>, e: E): void {
    for (const cb of set) cb(e);
  }
}
