// @divulga/workers — RUNNER fino que liga o módulo CHIPS ao Transport real + fila.
//
// Compõe (DESIGN §0): por chip ativo um ChipRunner (1 socket, 1 conjunto de raias,
// 1 sessão, 1 cadência + heartbeat de lease de raia); por conta um Reaper, um
// Relay, um Supervisor de chips e um Feedback de disparo singletons. O auth
// load/save delega a @divulga/crypto via AuthStore. A LÓGICA mora em
// @divulga/domain/chips; aqui só fiação/IO.
//
// FIAÇÃO DE RUNTIME (orquestracao-chips.md / integracao-zap.md / disparo-rapido.md):
//  - `iniciarOrquestracao` sobe os loops (relay → feedback → reaper → supervisor)
//    com UM AbortSignal raiz e UM `PublicadorSse` injetado; devolve `{parar}`.
//  - `iniciarChip` passa `kind`+`fakeConfig` ao transporte (corrige o throw da
//    factory p/ kind=fake) e liga os callbacks da SessaoChip ao publicador.
//  - UMA instância de `Fila` é compartilhada por TODOS os loops: `onTerminal`
//    vive in-memory na instância, então o ack do chip e o feedback de disparo
//    têm de puxar/escutar a MESMA `Fila` (senão o listener nunca dispara).
//
// Em PROD api e workers são processos separados e o publicador vira um adaptador
// Redis (// WIRE-PROD); aqui o publicador default é no-op.

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { criarFila } from "@divulga/queue";
import {
  criarTransporte,
  criarEchoGuard,
  InMemoryOutboundStore,
  type TransporteEtiquetado,
  type FakeConfig,
} from "@divulga/transport";
import {
  decryptChipAuth,
  encryptChipAuth,
  keyProviderFromEnv,
  type ChipAuthState,
  type KeyProvider,
} from "@divulga/crypto";
import type {
  AuthStore,
  Jid,
  FeedbackTerminal,
  ReceiptsEvento,
} from "@divulga/contracts";
// Ids no sabor que os objetos da fila/domínio carregam (casa sem casts).
import type { ChipId, Fila, GrupoId, Unsubscribe } from "@divulga/queue";
import {
  Atribuidor,
  Cadencia,
  ChipRunner,
  DespachoStore,
  HeartbeatRaia,
  Reaper,
  SessaoChip,
  diaNoFuso,
  garantirSaldoDia,
  saldoRestante,
  iniciarRelay,
  contabilizarTerminalCampanha,
  resolverReservaTerminal,
  persistirRecibos,
  emitir,
  resolver,
  type NotificacoesPort,
} from "@divulga/domain";

export const APP_NAME = "@divulga/workers";

const LEASE_TTL_MS = 30_000;
const LEASE_RAIA_TTL_MS = 120_000; // ≥ 3–4× o piso de cadência típico

// ───────────────────────────────────────────────────────────────────────────
// PublicadorSse — contrato FINO que a borda de runtime (apps/api/dev.ts) ligará
// ao SseBus + Topicos. Definido AQUI (não em @divulga/api) p/ manter a
// dependência num sentido só: dev.ts (api) importa @divulga/workers, nunca o
// contrário. Em prod o adaptador Redis implementa a mesma interface.
// ───────────────────────────────────────────────────────────────────────────
export interface PublicadorSse {
  /** Transição de sessão de um chip (/stream/chips/:id/session + /stream/chips). */
  sessao(
    chipId: string,
    evento: "qr" | "open" | "logged_out" | "estacionado",
    dados: unknown,
  ): void;
  /** Débito de saldo ao vivo (/stream/chips). */
  saldo(chipId: string, restante: number, dia: string): void;
  /** Feedback terminal por grupo de um disparo rápido (/stream/disparos/:id). */
  disparoTerminal(
    disparoId: string,
    grupoId: string,
    status: "entregue" | "nao_entregue",
  ): void;
}

/** Publicador NO-OP (worker standalone em prod sem SSE local; // WIRE-PROD). */
export const PUBLICADOR_NOOP: PublicadorSse = {
  sessao: () => {},
  saldo: () => {},
  disparoTerminal: () => {},
};

// ───────────────────────────────────────────────────────────────────────────
// NotificacoesPort — adaptador da borda ligado à conta. Os emissores do domínio
// (reaper varredor de cobertura → grupo_descoberto; pipeline → chaves_shopee/
// resolucao_indisponivel) recebem esta porta MÍNIMA. Best-effort: NUNCA propaga
// throw (notificação é efeito colateral, fora do caminho crítico).
// ───────────────────────────────────────────────────────────────────────────
function criarNotifPort(contaId: string): NotificacoesPort {
  return {
    async emitir(e) {
      try {
        await emitir({ db: prisma }, contaId, e);
      } catch (err) {
        console.error(`[${APP_NAME}] notif.emitir ${e.tipo}`, err);
      }
    },
    async resolver(e) {
      try {
        await resolver({ db: prisma }, contaId, e);
      } catch (err) {
        console.error(`[${APP_NAME}] notif.resolver ${e.tipo}`, err);
      }
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// sleep cancelável por AbortSignal (compartilhado pelos loops dirigidos por relógio).
// ───────────────────────────────────────────────────────────────────────────
function sleep(ms: number, sinal: AbortSignal): Promise<void> {
  if (ms <= 0 || sinal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const t = setTimeout(onDone, ms);
    function onDone(): void {
      clearTimeout(t);
      sinal.removeEventListener("abort", onDone);
      resolve();
    }
    sinal.addEventListener("abort", onDone, { once: true });
  });
}

// ───────────────────────────────────────────────────────────────────────────
// AuthStore Prisma+crypto — cripto/PG ficam FORA do transporte. DESIGN §8.
// ───────────────────────────────────────────────────────────────────────────
function criarAuthStore(chipId: ChipId, keys: KeyProvider): AuthStore {
  // O EncryptedBlob carrega campos binários em base64 (text); as colunas
  // chip_auth.{blob_cifrado,iv,tag} são Bytes — ponte base64 ↔ Buffer na borda.
  return {
    async loadAuth(): Promise<unknown | null> {
      const row = await prisma.chipAuth.findUnique({ where: { chipId } });
      if (!row) return null;
      return decryptChipAuth(
        {
          keyId: row.keyId,
          iv: Buffer.from(row.iv).toString("base64"),
          authTag: Buffer.from(row.tag).toString("base64"),
          ciphertext: Buffer.from(row.blobCifrado).toString("base64"),
        },
        keys,
      );
    },
    async saveAuth(blob: unknown): Promise<void> {
      const enc = encryptChipAuth(blob as ChipAuthState, keys);
      const data = {
        blobCifrado: Buffer.from(enc.ciphertext, "base64"),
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
// fakeConfigDev — config de pareamento fake (dev/teste): QR → open → grupos.
// O FakeTransport.connect() já dispara onQr (se qr_antes_de_abrir) → onOpen →
// onGroups síncrono; aqui só fornecemos o telefone + os grupos de discovery.
// ───────────────────────────────────────────────────────────────────────────
export function fakeConfigDev(chipId: ChipId): FakeConfig {
  return {
    telefone: `55119${String(chipId).slice(0, 8)}`,
    qr_antes_de_abrir: true,
    grupos: [
      // jid usa o brand Zod-inferido de GrupoDescoberto (mesmo string em runtime).
      { jid: "fake-grupo-1@g.us" as never, subject: "Grupo Fake 1" },
      { jid: "fake-grupo-2@g.us" as never, subject: "Grupo Fake 2" },
    ],
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Bootstrap de um ChipRunner ligado ao Transport real.
// ───────────────────────────────────────────────────────────────────────────
export interface RunnerHandle {
  runner: ChipRunner;
  sessao: SessaoChip;
  heartbeat: HeartbeatRaia;
  transport: TransporteEtiquetado;
  parar: () => Promise<void>;
}

export interface IniciarChipOpts {
  contaId: string;
  chipId: ChipId;
  fusoConta: string;
  keys: KeyProvider;
  sinal: AbortSignal;
  /** A MESMA Fila dos demais loops (onTerminal in-memory por instância). */
  fila: Fila;
  /** Borda de runtime (SSE). Default no-op (worker standalone). */
  publicador?: PublicadorSse;
  /** Config de transporte fake (dev/teste). Default = fakeConfigDev. */
  fakeConfig?: FakeConfig;
  /** Força a impl do transporte; default = env TRANSPORT, fallback fake. */
  kind?: "fake" | "baileys";
}

export async function iniciarChip(opts: IniciarChipOpts): Promise<RunnerHandle> {
  const { contaId, chipId, fusoConta, keys, sinal, fila } = opts;
  const pub = opts.publicador ?? PUBLICADOR_NOOP;
  const despachoStore = new DespachoStore({ db: prisma });
  const atribuidor = new Atribuidor({ db: prisma });
  const echoGuard = criarEchoGuard(new InMemoryOutboundStore());

  // AbortController POR CHIP, encadeado ao sinal raiz: descer o chip
  // (disable/archive/logout) aborta o loop deste runner SEM derrubar os demais.
  // O sinal raiz continua abortando todos (shutdown global).
  const acChip = new AbortController();
  if (sinal.aborted) acChip.abort();
  else sinal.addEventListener("abort", () => acChip.abort(), { once: true });
  const sinalChip = acChip.signal;

  // Estado mutável de raias detidas (epoch p/ heartbeat).
  let raias: GrupoId[] = [];
  const epochPorRaia = new Map<string, number>();

  // leaseGuard = "posso deter o socket?" — single-owner do socket + raia. Verdade:
  //  - SEM raias atribuídas ainda (raias.length===0): aguardando atribuição/discovery
  //    → PODE abrir (é o discovery que descobre os grupos e gera a atribuição);
  //  - COM raias atribuídas: só detém o socket se detém o lease de ≥1 raia
  //    (epochPorRaia populado a cada reserva via onRaiasDetidas). Sem lease real,
  //    NÃO abre (anti split-brain). // antes epochPorRaia ficava SEMPRE vazio.
  const leaseGuard = async (): Promise<boolean> => raias.length === 0 || epochPorRaia.size > 0;

  const kind = opts.kind ?? ((process.env.TRANSPORT as "fake" | "baileys") ?? "fake");
  const transport = criarTransporte({
    authStore: criarAuthStore(chipId, keys),
    config: { jitter_min_ms: 1000, jitter_max_ms: 5000 },
    leaseGuard,
    // ponte de brand: o transporte usa o ChipId manual de contracts; o domínio/
    // fila usam o sabor Zod. Mesmo string em runtime.
    chip_id: chipId as never,
    echoGuard,
    kind,
    // FIX: kind=fake EXIGE fakeConfig (factory.ts lança sem ela). Sem isso o
    // boot do runner morre. Em prod (baileys) fakeConfig é ignorado.
    ...(kind === "fake"
      ? { fakeConfig: (opts.fakeConfig ?? fakeConfigDev(chipId)) as never }
      : {}),
  });

  // RECIBOS (§3) — onReceipts é per-chip (transporte etiquetado). O recibo NÃO
  // muda estado de sessão, então é ligado AQUI direto no transporte (fora da
  // SessaoChip). persistirRecibos faz upsert idempotente por participante; o
  // callback é best-effort (try/catch) p/ que um recibo nunca derrube o runner.
  const unsubRecibos = transport.onReceipts((recibos: ReceiptsEvento) => {
    void persistirRecibos({ db: prisma }, contaId, recibos).catch((e) =>
      console.error(`[${APP_NAME}] recibos chip ${chipId}`, e),
    );
  });

  const cadencia = new Cadencia();

  // telefone capturado no onGroups/onOpen p/ reportar no publicador.
  const sessao = new SessaoChip({
    transport,
    persistirEstado: async (estado, telefone) => {
      await withConta(
        contaId,
        (tx) =>
          tx.chip.update({
            where: { id: chipId },
            data: { estadoSessao: estado, ...(telefone ? { telefone } : {}) },
          }),
        prisma,
      );
    },
    reconciliarMembership: async (grupos) => {
      // Upsert grupo + chip_grupo.participa (snapshot do discovery) — simplificado.
      await withConta(
        contaId,
        async (tx) => {
          for (const g of grupos) {
            const grupo = await tx.grupo.upsert({
              where: { contaId_jid: { contaId, jid: g.jid } },
              update: { subject: g.subject, membership: "ativo" },
              create: { contaId, jid: g.jid, subject: g.subject, membership: "ativo" },
            });
            await tx.chipGrupo.upsert({
              where: { chipId_grupoId: { chipId, grupoId: grupo.id } },
              update: { participa: true },
              create: { chipId, grupoId: grupo.id, contaId, participa: true },
            });
            // ponte de brand: GrupoDescoberto.jid é Zod-branded; o cache/`send`
            // usam o brand manual de contracts — mesmo string em runtime.
            jidCache.set(grupo.id, g.jid as unknown as Jid);
          }
        },
        prisma,
      );
      await atribuidor.recalcular(contaId);
      raias = await atribuidor.raiasDoChip(contaId, chipId);
    },
    // Callbacks → publicador (antes só console.log). A máquina de estados não muda.
    publicarQr: (qr) => pub.sessao(chipId, "qr", { qr }),
    descartarCredencial: async () => {
      await prisma.chipAuth.deleteMany({ where: { chipId } });
      pub.sessao(chipId, "logged_out", {});
    },
    notificar: (tipo) => {
      if (tipo === "chip_estacionado") pub.sessao(chipId, "estacionado", {});
    },
    acordarConsumo: () => {
      // onOpen → sessão aberta: o loop de consumo respeita sessaoAberta(). Publica
      // "open" SÍNCRONO (a UI sai do QR já, sem esperar query) e o saldo inicial
      // logo em seguida (async, best-effort).
      pub.sessao(chipId, "open", {});
      void publicarSaldoAtual();
    },
  });

  // JID por grupo — preenchido pelo discovery (reconciliarMembership); fallback.
  const jidCache = new Map<string, Jid>();
  const jidDoGrupo = (grupo: GrupoId): Jid => jidCache.get(grupo) ?? (`${grupo}@g.us` as Jid);

  // Limite efetivo + saldo do dia.
  const chipRow = await prisma.chip.findUnique({ where: { id: chipId } });
  const janela = (await prisma.conta.findUnique({ where: { id: contaId } }))?.janelaAtivaChips as
    | { hora_ini: number; hora_fim: number }
    | undefined;
  const janelaHoras = janela ? Math.max(1, janela.hora_fim - janela.hora_ini) : 24;
  const limiteEfetivo = chipRow?.limiteEfetivoHoje ?? 200;
  cadencia.configurar(chipId, {
    janelaAtivaHoras: janelaHoras,
    limiteEfetivoDia: limiteEfetivo,
    jitterMinMs: chipRow?.jitterMinMs ?? 1000,
    jitterMaxMs: chipRow?.jitterMaxMs ?? 5000,
  });
  const dia = () => diaNoFuso(new Date(), fusoConta);
  const diaStr = (): string => dia().toISOString().slice(0, 10);
  await garantirSaldoDia({ db: prisma }, contaId, chipId, dia(), limiteEfetivo);

  const publicarSaldoAtual = async (): Promise<number> => {
    const r = await saldoRestante({ db: prisma }, contaId, chipId, dia());
    pub.saldo(chipId, r, diaStr());
    return r;
  };

  const heartbeat = new HeartbeatRaia({
    fila,
    contaId,
    chipId,
    leaseRaiaTtlMs: LEASE_RAIA_TTL_MS,
    raiasDetidas: () =>
      [...epochPorRaia.entries()].map(([grupo, epoch]) => ({ grupo: grupo as GrupoId, epoch })),
    aoPerderRaia: (grupo) => {
      epochPorRaia.delete(grupo);
      raias = raias.filter((g) => g !== grupo);
    },
  });

  const runner = new ChipRunner({
    chip: { id: chipId, contaId, jidDoGrupo },
    fila,
    transport,
    despachoStore,
    cadencia,
    raias: () => raias,
    sessaoAberta: () => sessao.operavel(),
    saldoRestante: () => saldoRestante({ db: prisma }, contaId, chipId, dia()),
    dia,
    leaseTtlMs: LEASE_TTL_MS,
    leaseRaiaTtlMs: LEASE_RAIA_TTL_MS,
    // Pós-ack: publica saldo ao vivo na borda (best-effort).
    onEnvioOk: () => void publicarSaldoAtual(),
    // Pós-reserva: aprende as raias detidas (epoch) p/ o heartbeat renovar o
    // lease com o epoch exato e p/ o leaseGuard refletir posse REAL. Reconcilia
    // o Map ao conjunto detido AGORA (some raias que o owner não detém mais).
    onRaiasDetidas: (detidas) => {
      epochPorRaia.clear();
      for (const { grupo, epoch } of detidas) epochPorRaia.set(grupo, epoch);
    },
  });

  await sessao.iniciar();
  heartbeat.iniciar();
  void runner.run(sinalChip);

  return {
    runner,
    sessao,
    heartbeat,
    transport,
    parar: async () => {
      // Descer o chip: ABORTA o loop deste runner (cessa consumo), para o
      // heartbeat, e DESTRÓI o socket (sessao.perdeuLease → transport.destroy +
      // estado desconectado) honrando o single-owner/anti split-brain. Sem o
      // abort+destroy o runner zumbi continuaria despachando por um chip
      // desabilitado e o socket Baileys ficaria pendurado.
      acChip.abort();
      heartbeat.parar();
      sessao.parar();
      unsubRecibos();
      try {
        await sessao.perdeuLease();
      } catch (e) {
        console.error(`[${APP_NAME}] parar chip ${chipId}`, e);
      }
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Reaper singleton por conta — loop dirigido por relógio.
// ───────────────────────────────────────────────────────────────────────────
export function iniciarReaper(opts: {
  contaId: string;
  fusoConta: string;
  intervaloMs: number;
  sinal: AbortSignal;
  fila: Fila;
}): { parar: () => void } {
  // Porta de notificações injetada: o varredor de cobertura do reaper emite
  // `grupo_descoberto` (e o ramo pós-envio emite `despacho_incerto`).
  const reaper = new Reaper({
    db: prisma,
    fila: opts.fila,
    fusoConta: opts.fusoConta,
    notif: criarNotifPort(opts.contaId),
  });
  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await reaper.tick(opts.contaId);
      } catch (e) {
        console.error(`[${APP_NAME}] reaper`, e);
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// RELAY singleton — drena a outbox dos producers → fila (at-least-once). A
// idempotência vive na fila (depositar: tombstone + skipDuplicates), então o
// relay re-deposita sem duplicar. Rede de segurança por tick; LISTEN/NOTIFY na
// outbox daria latência baixa. DESIGN producers §4. Honra o AbortSignal raiz.
// ───────────────────────────────────────────────────────────────────────────
export function iniciarRelayOutbox(opts: {
  contaId: string;
  intervaloMs: number;
  sinal: AbortSignal;
  fila: Fila;
}): () => void {
  const parar = iniciarRelay(
    { db: prisma, fila: opts.fila },
    {
      intervaloMs: opts.intervaloMs,
      contas: async () => [opts.contaId],
      onErro: (e) => console.error(`[${APP_NAME}] relay`, e),
    },
  );
  // Propaga o abort raiz ao loop interno do relay (que só expõe `parar`).
  opts.sinal.addEventListener("abort", parar, { once: true });
  return parar;
}

// ───────────────────────────────────────────────────────────────────────────
// FEEDBACK de disparo — registra UM listener `onTerminal` na MESMA Fila e
// publica o status por grupo do disparo rápido. Resolve grupoId + origem via o
// próprio FeedbackTerminal (batch_id = disparo_id p/ origem disparo_rapido) +
// o grupoId do pedido. Singleton por processo (NÃO por chip).
// ───────────────────────────────────────────────────────────────────────────
export function iniciarFeedbackDisparo(opts: {
  contaId: string;
  publicador: PublicadorSse;
  fila: Fila;
}): Unsubscribe {
  return opts.fila.onTerminal((f: FeedbackTerminal) => {
    void resolverEpublicarDisparo(opts.publicador, f);
  });
}

async function resolverEpublicarDisparo(
  pub: PublicadorSse,
  f: FeedbackTerminal,
): Promise<void> {
  if (f.origem.tipo !== "disparo_rapido") return; // só disparo rápido tem /stream/disparos/:id.
  const pedido = await prisma.pedido.findUnique({
    where: { idPedido: f.id_pedido as string },
    select: { grupoId: true },
  });
  if (!pedido) return;
  pub.disparoTerminal(f.batch_id as string, pedido.grupoId, f.estado);
}

// ───────────────────────────────────────────────────────────────────────────
// FEEDBACK de CAMPANHA — irmão do feedback de disparo: registra UM listener
// `onTerminal` na MESMA Fila e, p/ cada terminal de origem=campanha, fecha o
// ciclo. Reaproveita a LÓGICA pura de @divulga/domain (testável); aqui só orquestra:
//   (a) resolverReservaTerminal — reserva tentativa → definitiva|liberada;
//   (b) contabilizarTerminalCampanha — agrega no campanha_link_status e fecha
//       ✅/⚠️/❌ quando TODOS os grupos do link terminam (não no depósito).
// Casa produto+ciclo pelo id_pedido via reserva_cooldown (que já os carrega) —
// evita parsear o id_pedido ou estender o envelope FeedbackTerminal. Singleton
// por processo (NÃO por chip). `aplicarReacao` aplica o react no zap (best-effort).
// ───────────────────────────────────────────────────────────────────────────
export function iniciarFeedbackCampanha(opts: {
  contaId: string;
  fila: Fila;
  /** Aplica a reação final ⌛→✅/⚠️/❌ no grupo de entrada (best-effort). Opcional. */
  aplicarReacao?: (linkStatusId: string, reacao: "check" | "warn" | "x") => void;
}): Unsubscribe {
  return opts.fila.onTerminal((f: FeedbackTerminal) => {
    void reagirTerminalCampanha(opts, f).catch((e) =>
      console.error(`[${APP_NAME}] feedback campanha`, e),
    );
  });
}

async function reagirTerminalCampanha(
  opts: {
    contaId: string;
    aplicarReacao?: (linkStatusId: string, reacao: "check" | "warn" | "x") => void;
  },
  f: FeedbackTerminal,
): Promise<void> {
  if (f.origem.tipo !== "campanha") return; // disparo rápido tem outro handler.

  // Resolve produto+ciclo pelo id_pedido (a reserva_cooldown já os carrega; índice
  // @@index([idPedido])). Imutáveis — lidos UMA vez no início.
  const reserva = await prisma.reservaCooldown.findFirst({
    where: { idPedido: f.id_pedido as string },
    select: { produtoCanonicoId: true, cicloCooldown: true },
  });
  if (!reserva) return; // sem reserva (não é campanha cooldown) → nada a fechar.

  const contaId = f.conta_id as string;
  const entregue = f.estado === "entregue";

  // (a) PRIMEIRO resolve o ciclo da reserva (CAS idempotente).
  await resolverReservaTerminal({ db: prisma }, {
    contaId,
    idPedido: f.id_pedido as string,
    entregue,
  });

  // (b) DEPOIS contabiliza o terminal e fecha o link-status por agregação.
  const { fechou } = await contabilizarTerminalCampanha({ db: prisma }, {
    contaId,
    campanhaId: f.batch_id as string,
    produtoCanonicoId: reserva.produtoCanonicoId,
    ciclo: reserva.cicloCooldown,
    entregue,
  });

  // Reação final no zap (best-effort): só quando ESTE terminal FECHOU o link.
  if (fechou && opts.aplicarReacao) {
    const cls = await prisma.campanhaLinkStatus.findFirst({
      where: {
        campanhaId: f.batch_id as string,
        produtoCanonicoId: reserva.produtoCanonicoId,
        cicloCooldown: reserva.cicloCooldown,
      },
      select: { id: true },
    });
    if (cls) opts.aplicarReacao(cls.id, fechou);
  }
}

// ───────────────────────────────────────────────────────────────────────────
// SUPERVISOR de chips — sobe/derruba ChipRunners por poll do DB (dev). Um chip
// PRECISA de runner quando está `ativo` OU em pareamento (`qr_pendente`). PROD:
// trocar o poll por LISTEN/NOTIFY do `connect` — // WIRE-PROD.
// ───────────────────────────────────────────────────────────────────────────
export function iniciarSupervisorChips(opts: {
  contaId: string;
  fusoConta: string;
  keys: KeyProvider;
  intervaloMs: number;
  sinal: AbortSignal;
  publicador: PublicadorSse;
  fila: Fila;
}): { parar: () => Promise<void> } {
  const ativos = new Map<string, RunnerHandle>();
  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      let querSet: Set<string> | undefined;
      try {
        const querem = await prisma.chip.findMany({
          where: {
            contaId: opts.contaId,
            OR: [{ estado: "ativo" }, { estadoSessao: "qr_pendente" }],
          },
          select: { id: true },
        });
        querSet = new Set(querem.map((c) => c.id));

        // SOBE os que faltam. Cada boot em seu PRÓPRIO try/catch: um chip
        // quebrado (auth corrompido etc.) NÃO bloqueia o boot dos demais nem a
        // fase DESCE deste tick.
        for (const c of querem) {
          if (ativos.has(c.id)) continue;
          try {
            ativos.set(
              c.id,
              await iniciarChip({
                contaId: opts.contaId,
                chipId: c.id as ChipId,
                fusoConta: opts.fusoConta,
                keys: opts.keys,
                sinal: opts.sinal,
                fila: opts.fila,
                publicador: opts.publicador,
              }),
            );
          } catch (e) {
            console.error(`[${APP_NAME}] supervisor: boot chip ${c.id}`, e);
          }
        }
      } catch (e) {
        console.error(`[${APP_NAME}] supervisor`, e);
      }
      // DESCE os que saíram (disable/archive/logout terminal). FORA do try da
      // fase SOBE: o teardown de um chip que saiu nunca depende do sucesso do
      // boot/poll. Só roda se o poll deste tick teve sucesso (querSet definido).
      if (querSet) {
        for (const [id, h] of [...ativos]) {
          if (!querSet.has(id)) {
            ativos.delete(id);
            await h.parar();
          }
        }
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return {
    parar: async () => {
      const handles = [...ativos.values()];
      ativos.clear();
      await Promise.all(handles.map((h) => h.parar()));
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// iniciarOrquestracao — sobe TODOS os loops com 1 AbortSignal raiz + 1 Fila
// compartilhada + 1 PublicadorSse. ORDEM DE BOOT (deps ↓):
//   1. relay (outbox→fila)  2. feedback (onTerminal)  3. reaper  4. supervisor.
// Desligamento em ordem inversa. DESIGN §4.
// ───────────────────────────────────────────────────────────────────────────
export async function iniciarOrquestracao(opts: {
  sinal: AbortSignal;
  publicador?: PublicadorSse;
  contaId?: string;
}): Promise<{ parar: () => Promise<void>; fila: Fila }> {
  const contaId = opts.contaId ?? CONTA_PADRAO;
  const publicador = opts.publicador ?? PUBLICADOR_NOOP;
  const sinal = opts.sinal;

  const conta = await prisma.conta.findUnique({ where: { id: contaId } });
  const fusoConta = conta?.fuso ?? "America/Sao_Paulo";
  const keys = keyProviderFromEnv();

  // UMA Fila p/ todos (onTerminal in-memory por instância: ack do chip e o
  // feedback de disparo TÊM de compartilhar a mesma instância).
  const fila = criarFila({ db: prisma });

  // 1. RELAY — pedidos já gravados pela api fluem p/ a fila.
  const pararRelay = iniciarRelayOutbox({ contaId, intervaloMs: 1_000, sinal, fila });

  // 2. FEEDBACK DISPARO — registra onTerminal ANTES de qualquer envio.
  const pararFeedback = iniciarFeedbackDisparo({ contaId, publicador, fila });

  // 2b. FEEDBACK CAMPANHA — MESMA Fila/onTerminal, filtra origem=campanha: fecha
  //     reserva_cooldown (definitiva|liberada) + agrega o campanha_link_status
  //     (✅ só quando TODOS entregam, ⚠️ parcial, ❌ nenhum).
  const pararFeedbackCampanha = iniciarFeedbackCampanha({ contaId, fila });

  // 3. REAPER — recupera leases órfãos / fecha incertos + varre cobertura
  //    (aguardando_cobertura → grupo_descoberto).
  const reaper = iniciarReaper({ contaId, fusoConta, intervaloMs: 5_000, sinal, fila });

  // 4. SUPERVISOR — sobe/derruba ChipRunners (consumo+cadência+sessão+heartbeat).
  const sup = iniciarSupervisorChips({
    contaId,
    fusoConta,
    keys,
    intervaloMs: 2_500,
    sinal,
    publicador,
    fila,
  });

  console.log(`[${APP_NAME}] orquestração iniciada (conta=${contaId}, fuso=${fusoConta})`);

  return {
    fila,
    parar: async () => {
      // ordem inversa do boot.
      await sup.parar();
      pararFeedbackCampanha();
      pararFeedback();
      reaper.parar();
      pararRelay();
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Entrypoint dev STANDALONE — sobe só os loops (sem api/SSE local; publicador
// no-op). O all-in-one (api + loops, SseBus compartilhado) vive em
// apps/api/src/dev.ts. Em prod este entry é o worker singleton (// WIRE-PROD:
// publicador = adaptador Redis).
// ───────────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const ac = new AbortController();
  const orq = await iniciarOrquestracao({ sinal: ac.signal });

  const desligar = async (): Promise<void> => {
    ac.abort();
    await orq.parar();
    process.exit(0);
  };
  process.on("SIGINT", () => void desligar());
  process.on("SIGTERM", () => void desligar());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`[${APP_NAME}] falha no bootstrap`, e);
    process.exit(1);
  });
}
