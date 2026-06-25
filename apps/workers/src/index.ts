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
//  - `iniciarChip` monta o transporte REAL (Baileys) e liga os callbacks da
//    SessaoChip ao publicador. REAL-ONLY: não há toggle nem pareamento fake.
//  - UMA instância de `Fila` é compartilhada por TODOS os loops: `onTerminal`
//    vive in-memory na instância, então o ack do chip e o feedback de disparo
//    têm de puxar/escutar a MESMA `Fila` (senão o listener nunca dispara).
//
// Em PROD api e workers são processos separados e o publicador vira um adaptador
// Redis (// WIRE-PROD); aqui o publicador default é no-op.

import { prisma, withAccount, DEFAULT_ACCOUNT } from "@divulga/db";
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
import type {
  AuthStore,
  Jid,
  MessageId,
  ChipId as ChipIdContract,
  TerminalFeedback,
  GroupsEvent,
  InboundEvent,
  ReceiptsEvent,
  SendContent,
  Transport,
  GroupReaderTransport,
} from "@divulga/contracts";
// Ids no sabor que os objetos da fila/domínio carregam (casa sem casts).
import type { AccountId, ChipId, Queue, GroupId, Unsubscribe } from "@divulga/queue";
import {
  Assigner,
  Cadence,
  ChipRunner,
  DispatchStore,
  LaneHeartbeat,
  Reaper,
  ChipSession,
  dayInTz,
  ensureDayBalance,
  remainingBalance,
  warmupCurve,
  daysElapsed,
  startRelay,
  onInbound,
  loadCampaignByEntryGroup,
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

// Borda das chaves Shopee da conta (decifra + monta o client real). Re-exportado
// p/ a api (acionadores) usar a MESMA resolução por-conta. (C7)
export {
  decryptedAccountKeys,
  shopeeForAccount,
  invalidateShopeeAccount,
  type DecryptedAccountKeys,
  type AccountKeyState,
} from "./shopee-account.js";

// Ponte de runtime dos CONTROLES (reverter): handles vivos (Fila + registry) que
// a borda da api alcança no all-in-one. (C11/C12)
export {
  publishRuntimeControls,
  clearRuntimeControls,
  controlsRuntimeForAccount,
  type RuntimeControls,
} from "./controls-runtime.js";

const LEASE_TTL_MS = 30_000;
const LANE_LEASE_TTL_MS = 120_000; // ≥ 3–4× o piso de cadência típico

// Mapa de reação (link-status) → emoji do wire. ⌛ na chegada; ✅/⚠️/❌ no fecho.
const EMOJI: Record<"hourglass" | FinalReaction, string> = {
  hourglass: "⌛", // ⌛
  check: "✅", // ✅
  warn: "⚠️", // ⚠️
  x: "❌", // ❌
};

// ───────────────────────────────────────────────────────────────────────────
// PublicadorSse — contrato FINO que a borda de runtime (apps/api/dev.ts) ligará
// ao SseBus + Topicos. Definido AQUI (não em @divulga/api) p/ manter a
// dependência num sentido só: dev.ts (api) importa @divulga/workers, nunca o
// contrário. Em prod o adaptador Redis implementa a mesma interface.
// ───────────────────────────────────────────────────────────────────────────
export interface SsePublisher {
  /** Transição de sessão de um chip (/stream/chips/:id/session + /stream/chips). */
  session(
    chipId: string,
    event: "qr" | "open" | "logged_out" | "parked",
    data: unknown,
  ): void;
  /** Débito de saldo ao vivo (/stream/chips). */
  balance(chipId: string, remaining: number, day: string): void;
  /** Feedback terminal por grupo de um disparo rápido (/stream/disparos/:id). */
  blastTerminal(
    blastId: string,
    groupId: string,
    status: "delivered" | "not_delivered",
  ): void;
}

/** Publicador NO-OP (worker standalone em prod sem SSE local; // WIRE-PROD). */
export const PUBLISHER_NOOP: SsePublisher = {
  session: () => {},
  balance: () => {},
  blastTerminal: () => {},
};

// ───────────────────────────────────────────────────────────────────────────
// NotificacoesPort — adaptador da borda ligado à conta. Os emissores do domínio
// (reaper varredor de cobertura → grupo_descoberto; pipeline → chaves_shopee/
// resolucao_indisponivel) recebem esta porta MÍNIMA. Best-effort: NUNCA propaga
// throw (notificação é efeito colateral, fora do caminho crítico).
// ───────────────────────────────────────────────────────────────────────────
function createNotifPort(accountId: string): NotificationsPort {
  return {
    async emit(e) {
      try {
        await emit({ db: prisma }, accountId, e);
      } catch (err) {
        console.error(`[${APP_NAME}] notif.emitir ${e.type}`, err);
      }
    },
    async resolve(e) {
      try {
        await resolve({ db: prisma }, accountId, e);
      } catch (err) {
        console.error(`[${APP_NAME}] notif.resolver ${e.type}`, err);
      }
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// sleep cancelável por AbortSignal (compartilhado pelos loops dirigidos por relógio).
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
// AuthStore Prisma+crypto — cripto/PG ficam FORA do transporte. DESIGN §8.
// ───────────────────────────────────────────────────────────────────────────
function createAuthStore(chipId: ChipId, keys: KeyProvider): AuthStore {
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
// Bootstrap de um ChipRunner ligado ao Transport real.
// ───────────────────────────────────────────────────────────────────────────
export interface RunnerHandle {
  runner: ChipRunner;
  session: ChipSession;
  heartbeat: LaneHeartbeat;
  transport: LabeledTransport;
  /** Recomputa a cadência do chip vivo (A7: passo de rampa / reset diário). */
  reconfigureCadence: (cfg: CadenceConfig) => void;
  /**
   * Botão "Atualizar": re-fetch + reconcilia + atualiza o estado VIVO do runner
   * (raias + jidCache), não só o banco — senão grupo novo/reapado não chega ao
   * roteamento até o próximo discovery. §refresh-membros (audit #5/#6).
   */
  resyncMembership: () => Promise<{ groups: number; reaped: number }>;
  stop: () => Promise<void>;
}

// ───────────────────────────────────────────────────────────────────────────
// RegistryChips — port MÍNIMO que o supervisor expõe p/ os schedulers
// (rampa/reset/reação) alcançarem um chip VIVO: resolver seu transporte (revoke/
// react) e recomputar sua cadência (A7). Sem isto os schedulers só tocariam o DB
// e o runtime do chip ficaria defasado até o próximo boot.
// ───────────────────────────────────────────────────────────────────────────
export interface ChipsRegistry {
  handle(chipId: string): RunnerHandle | undefined;
  transportOf(chipId: string): Transport | null;
  all(): Array<{ chipId: string; handle: RunnerHandle }>;
}

// Deps de PIPELINE da ingestão por CONTA: Shopee real JÁ com as chaves da conta
// (C7 — memoizado por contaId, TTL curto), Prisma + notif. Sem isto a ingestão
// resolveria com a fachada só-central e `converterAfiliado` nunca geraria link
// real. Notif liga a porta da conta (chaves_shopee/resolucao_indisponivel).
async function pipelineDepsOfAccount(accountId: string): Promise<PipelineDeps> {
  return {
    shopee: await shopeeForAccount(accountId),
    db: prisma,
    notif: createNotifPort(accountId),
    // CLICK-TRACKING: embrulha o link real do produto no redirect_wrapper → o
    // link do post vira a URL curta `/r/:slug` (slug curto inadivinhável =
    // chave; get-or-create idempotente por campanha×grupo, dentro de withConta/RLS).
    wrapper: createWrapperPort({
      db: prisma,
      baseUrl: process.env.REDIRECT_BASE_URL!,
    }),
  };
}

/**
 * Resolve o HERO do card ANTES do envio e o anexa em `content.previa.hero`
 * (imagem CHEIA + thumb 192px + dimensões). O transporte FAZ UPLOAD da imagem
 * cheia (waUploadToServer) e monta o `highQualityThumbnail` do WAUrlInfo →
 * HERO GRANDE do WhatsApp. Compõe pela imagem segura (`previa.imagem`, ref
 * opaca) via `comporHero` (fetch anti-SSRF + sharp). MEMOIZA por (url,mode,bg) —
 * o MESMO produto fanado p/ N grupos compõe 1× só. Falha (fetch/sharp) → LOGA e
 * segue SEM hero (fallback: preview pequeno/nada; nunca bloqueia o envio).
 *
 * Envolve o `send` do transporte na borda (worker), mantendo o objeto/typo
 * `BaileysTransport` intacto — o domínio (ChipRunner) continua chamando `send`
 * sem saber da resolução.
 */
function wireThumbnailResolution(
  transport: { send: BaileysTransportSend },
  chipId: string,
): void {
  // Cache por (url,mode,bg) → Promise<HeroComposto|null>: dedup do fan-out do
  // mesmo produto (N grupos) e dos reenvios determinísticos.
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
        // Anexa sem mutar o post persistido: spread raso da prévia.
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

/** Horas da janela ativa de chips da conta (base do piso de cadência). */
function windowHoursOfAccount(
  window: { hour_start: number; hour_end: number } | null | undefined,
): number {
  return window ? Math.max(1, window.hour_end - window.hour_start) : 24;
}

/**
 * A7 — monta a `CadenciaConfig` de um chip p/ um limite efetivo do dia. O MESMO
 * efeito que o boot, a rampa e o reset disparam (extraído p/ não divergir).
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
  /** A MESMA Fila dos demais loops (onTerminal in-memory por instância). */
  queue: Queue;
  /** Borda de runtime (SSE). Default no-op (worker standalone). */
  publisher?: SsePublisher;
  /**
   * Resolve o transporte de QUALQUER chip vivo (revogar-ao-confirmar precisa do
   * número que despachou, não necessariamente este). Opcional — sem ele o
   * revoke vira no-op "nao_acionavel". Fiado pelo supervisor com seu registry.
   */
  transportByChip?: (chipId: string) => Transport | null;
}

// ── MEMBERSHIP — reconciliação + reaper + delta (refresh de membros) ─────────
// Salt POR CONTA (cache de processo) p/ hashPseudonimo das identidades de membro.
// Lido 1× de Conta.metricaSalt. Sem salt → tracking de membro degradado (pula).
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

// Dedup de POOL: o MESMO group-participants.update chega em TODO chip que
// participa do grupo. Aplica o delta 1× por evento numa janela curta; sem isso
// o membros_count inflaria ×N(chips). Módulo-level de propósito (compartilhado
// entre TODAS as sessões deste processo).
// Limitação aceita (audit #4): a chave é por CONTEÚDO (o payload do Baileys não
// traz event-id), então add→sai→re-add do MESMO membro pelo MESMO autor em <60s
// colide e o 2º +1 é perdido (sub-conta 1). Auto-corrige no reconcile/pull-24h.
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

// Reconciliação por DIFERENÇA DE CONJUNTOS a partir de um snapshot COMPLETO
// (groupFetchAllParticipating): upsert dos presentes (membership=ativo, count
// absoluto + carimbo de frescor) E reaper dos ausentes (este chip saiu →
// participa=false; sem NENHUM chip cobrindo → membership=saiu). O reaper só roda
// em snapshot NÃO-VAZIO — um fetch vazio/transitório jamais zera a cobertura.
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
        const group = await tx.group.upsert({
          where: { accountId_jid: { accountId, jid: g.jid } },
          // UPDATE NÃO toca membership: preserva curado/cheio/inelegivel já
          // definidos (a promoção saiu/descoberto→ativo é condicional abaixo).
          // CREATE nasce 'ativo'. (audit #1: não rebaixar a curadoria do usuário.)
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
        // Reentrou no grupo (ou recém-descoberto) → promove a 'ativo'; NUNCA
        // rebaixa curado/cheio/inelegivel.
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

        // ── DIFF DE MEMBROS (join/left por diferença de conjuntos) ──
        // Só com lista REAL de participantes (um fetch sem lista NÃO zera o
        // conjunto). atual = hashes do snapshot; existente = grupo_membro.
        // Cold-start (existente vazio) = baseline: semeia SEM gerar join.
        const list = g.participants;
        if (salt && Array.isArray(list) && list.length > 0) {
          const current = new Set(list.map((p) => hashPseudonym(salt, p)));
          const rows = await tx.groupMember.findMany({
            where: { groupId: group.id },
            select: { userHash: true },
          });
          const existing = new Set(rows.map((r) => r.userHash));
          const coldStart = existing.size === 0;
          const joined = [...current].filter((h) => !existing.has(h));
          const left = [...existing].filter((h) => !current.has(h));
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
          // membros_count = COUNT(grupo_membro) — fonte ÚNICA (a UNIÃO real entre
          // chips, não a visão de 1 chip via atual.size). Mesma fonte do push →
          // os dois escritores convergem (audit #1/#2).
          const total = await tx.groupMember.count({ where: { groupId: group.id } });
          await tx.group.update({
            where: { id: group.id },
            data: { membersCount: total, membersCountReadAt: now },
          });
        }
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
          await tx.chipGroup.update({
            where: { chipId_groupId: { chipId, groupId: cg.groupId } },
            data: { participates: false },
          });
          const stillCovered = await tx.chipGroup.count({
            where: { groupId: cg.groupId, participates: true },
          });
          if (stillCovered === 0) {
            await tx.group.update({
              where: { id: cg.groupId },
              data: { membership: "left" },
            });
          }
          reaped += 1;
        }
      }
      return { groups: out, reaped };
    },
    prisma,
    { timeout: 60_000, maxWait: 5_000 }, // reconcile grande não pode estourar 5s
  );
}

// Botão "Atualizar" (e pega grupo novo): re-fetch COMPLETO por chip vivo +
// reconcilia (com reaper). Awaitable, devolve resumo, recalcula a atribuição no
// fim para o roteador refletir grupos novos/reapados. No-op se a orquestração
// não roda NESTE processo (deploy split).
export async function resyncAccountGroups(
  accountId: string,
): Promise<{ chips: number; groups: number; reaped: number }> {
  const rt = controlsRuntimeForAccount(accountId);
  if (!rt) return { chips: 0, groups: 0, reaped: 0 };
  let chips = 0;
  let groups = 0;
  let reaped = 0;
  // Delega ao runner VIVO de cada chip: ele faz fetch + reconcilia + atualiza o
  // próprio estado (raias + jidCache), não só o banco (audit #5/#6). Chip sem
  // socket vivo / fetch que falha → ressincronizarChip rejeita/null → pula (NÃO
  // reapa por engano). `grupos` soma por chip (cosmético no toast).
  for (const chipId of rt.allChips()) {
    const r = await rt.resyncChip(chipId).catch(() => null);
    if (!r) continue;
    chips += 1;
    groups += r.groups;
    reaped += r.reaped;
  }
  return { chips, groups, reaped };
}

export async function startChip(opts: StartChipOpts): Promise<RunnerHandle> {
  const { accountId, chipId, accountTz, keys, signal, queue } = opts;
  const pub = opts.publisher ?? PUBLISHER_NOOP;
  const dispatchStore = new DispatchStore({ db: prisma });
  const assigner = new Assigner({ db: prisma });
  // C2 — echo-guard DURÁVEL (chip_outbound_durable): sobrevive a restart, então
  // a msg fromMe deste chip nunca re-vira ingestão. `marcar` é idempotente por
  // PK [chip_id,message_id]; o reenvio determinístico continua no-op.
  const echoGuard = createEchoGuard(prismaEchoStore({ db: prisma, accountId }));

  // AbortController POR CHIP, encadeado ao sinal raiz: descer o chip
  // (disable/archive/logout) aborta o loop deste runner SEM derrubar os demais.
  // O sinal raiz continua abortando todos (shutdown global).
  const acChip = new AbortController();
  if (signal.aborted) acChip.abort();
  else signal.addEventListener("abort", () => acChip.abort(), { once: true });
  const chipSignal = acChip.signal;

  // Estado mutável de raias detidas (epoch p/ heartbeat).
  let lanes: GroupId[] = [];
  const epochByLane = new Map<string, number>();

  // leaseGuard = "posso deter o socket?" — single-owner do socket + raia. Verdade:
  //  - SEM raias atribuídas ainda (raias.length===0): aguardando atribuição/discovery
  //    → PODE abrir (é o discovery que descobre os grupos e gera a atribuição);
  //  - COM raias atribuídas: só detém o socket se detém o lease de ≥1 raia
  //    (epochPorRaia populado a cada reserva via onRaiasDetidas). Sem lease real,
  //    NÃO abre (anti split-brain). // antes epochPorRaia ficava SEMPRE vazio.
  const leaseGuard = async (): Promise<boolean> => lanes.length === 0 || epochByLane.size > 0;

  // REAL-ONLY: o transporte é SEMPRE o Baileys real (sem toggle, sem fake).
  const transport = createTransport({
    authStore: createAuthStore(chipId, keys),
    config: { jitter_min_ms: 1000, jitter_max_ms: 5000 },
    leaseGuard,
    // ponte de brand: o transporte usa o ChipId manual de contracts; o domínio/
    // fila usam o sabor Zod. Mesmo string em runtime.
    chip_id: chipId as never,
    echoGuard,
  });

  // RUNTIME (imagem): resolve a thumb do card ANTES do envio e a anexa em
  // content.previa.thumbnailJpeg (memoizado por url/mode/bg p/ o fan-out do
  // mesmo produto). O transporte continua burro (só repassa o Buffer pronto).
  wireThumbnailResolution(transport, chipId);

  // RECIBOS (§3) — onReceipts é per-chip (transporte etiquetado). O recibo NÃO
  // muda estado de sessão, então é ligado AQUI direto no transporte (fora da
  // SessaoChip). persistirRecibos faz upsert idempotente por participante; o
  // callback é best-effort (try/catch) p/ que um recibo nunca derrube o runner.
  const unsubReceipts = transport.onReceipts((receipts: ReceiptsEvent) => {
    // Salt lido por-evento (cacheado quando não-vazio) — NÃO congelado no boot,
    // p/ não ficar preso em "" se o salt for provisionado depois (audit #9). Sem
    // salt → não persiste (não pseudonimiza com chave pública), igual membership.
    void (async () => {
      const salt = await saltOfAccount(accountId);
      if (!salt) return;
      await persistReceipts(
        { db: prisma, hashUser: (lid) => hashPseudonym(salt, lid) },
        accountId,
        receipts,
      );
    })().catch((e) => console.error(`[${APP_NAME}] recibos chip ${chipId}`, e));
  });

  // C1 — INGESTÃO (§5). Espelha o padrão recibos: assina o hook cru `onInbound`
  // do transporte e delega a LÓGICA pronta `onInbound` (domínio). O echo-guard
  // durável vira o `ehEco`; o react ⌛/✅/⚠️/❌ sai pelo transporte DESTE chip
  // (dono do socket no grupo de entrada). A campanha-alvo é resolvida pelo
  // grupo de entrada (carregarCampanhaPorGrupoEntrada). Best-effort: um inbound
  // nunca derruba o runner.
  const unsubInbound = transport.onInbound((e: InboundEvent) => {
    const msg: InboundMsg = {
      accountId: accountId as AccountId,
      entryGroupJid: e.group_jid as string,
      messageId: e.message_id as string,
      key: e.key,
      text: e.text,
      chipId,
    };
    // Resolve as deps por-conta NO MOMENTO do inbound: o shopee carrega as chaves
    // DA CONTA (memoizado, TTL curto) → converterAfiliado gera link real. (C7)
    void pipelineDepsOfAccount(accountId)
      .then((pipelineDeps) =>
        onInbound(
          {
            ...pipelineDeps,
            loadCampaignByEntryGroup: (accountId, jid) =>
              loadCampaignByEntryGroup(prisma, accountId, jid),
            isEcho: (chipId, mid) => echoGuard.isOurs(chipId as ChipIdContract, mid as MessageId),
            applyReact: async (m, reaction) => {
              await transport.react(
                m.entryGroupJid as Jid,
                m.messageId as MessageId,
                EMOJI[reaction],
                m.key, // key crua inteira (fromMe+participant exatos p/ a web)
              );
            },
          },
          msg,
        ),
      )
      .catch((err) => console.error(`[${APP_NAME}] inbound chip ${chipId}`, err));
  });

  const cadence = new Cadence();

  // telefone capturado no onGroups/onOpen p/ reportar no publicador.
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
      // Reconciliação por DIFERENÇA (upsert presentes + reaper ausentes + carimbo
      // de frescor), a MESMA reusada pelo botão "Atualizar". §refresh-membros.
      const { groups: upserted } = await reconcileMembershipDb(
        accountId,
        chipId,
        groups,
      );
      // ponte de brand: jid é Zod-branded; o cache/`send` usam o brand manual de
      // contracts — mesmo string em runtime.
      for (const g of upserted) jidCache.set(g.id, g.jid as unknown as Jid);
      await assigner.recalculate(accountId);
      lanes = await assigner.chipLanes(accountId, chipId);
    },
    applyMembersDelta: async (e) => {
      // EVENT-DRIVEN: push de entrar/sair → grava membro_evento (log) + atualiza o
      // conjunto materializado (grupo_membro) + membros_count. Zero query ao
      // WhatsApp. Dedup de pool (1×/evento). A recalibração do absoluto fica por
      // conta do reconcile (connect/Atualizar), não de um pull aqui.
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
            select: { id: true },
          }),
        prisma,
      );
      if (!group) return; // grupo ainda não descoberto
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
          // change = nº REAL de linhas mudadas em grupo_membro (não o tamanho do
          // payload: createMany skipDuplicates pode inserir menos; deleteMany pode
          // achar 0). É o delta verdadeiro do conjunto.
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
          // membros_count INCREMENTAL pelo change real — NÃO COUNT absoluto: se
          // grupo_membro ainda não foi semeado por um reconcile, COUNT zeraria o
          // valor real (audit #5/#14). Ancorado em COUNT pelo reconcile, ambos
          // convergem. Como change ≤ linhas existentes, nunca fica negativo.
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
    // Callbacks → publicador (antes só console.log). A máquina de estados não muda.
    publishQr: (qr) => pub.session(chipId, "qr", { qr }),
    discardCredential: async () => {
      await prisma.chipAuth.deleteMany({ where: { chipId } });
      pub.session(chipId, "logged_out", {});
    },
    notify: (type) => {
      if (type === "chip_parked") pub.session(chipId, "parked", {});
    },
    wakeConsumption: () => {
      // onOpen → sessão aberta: o loop de consumo respeita sessaoAberta(). Publica
      // "open" SÍNCRONO (a UI sai do QR já, sem esperar query) e o saldo inicial
      // logo em seguida (async, best-effort).
      pub.session(chipId, "open", {});
      void publishCurrentBalance();
    },
  });

  // JID por grupo — preenchido pelo discovery (reconciliarMembership); fallback.
  const jidCache = new Map<string, Jid>();
  const groupJid = (group: GroupId): Jid => jidCache.get(group) ?? (`${group}@g.us` as Jid);

  // Limite efetivo + saldo do dia.
  const chipRow = await prisma.chip.findUnique({ where: { id: chipId } });
  const window = (await prisma.account.findUnique({ where: { id: accountId } }))?.chipsActiveWindow as
    | { hour_start: number; hour_end: number }
    | undefined;
  const windowHours = windowHoursOfAccount(window);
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

  const heartbeat = new LaneHeartbeat({
    queue,
    accountId,
    chipId,
    laneLeaseTtlMs: LANE_LEASE_TTL_MS,
    heldLanes: () =>
      [...epochByLane.entries()].map(([group, epoch]) => ({ group: group as GroupId, epoch })),
    onLoseLane: (group) => {
      epochByLane.delete(group);
      lanes = lanes.filter((g) => g !== group);
    },
  });

  // C12 — REVOGAR-AO-CONFIRMAR. Deps de controles/reverter p/ o hook pós-ack: o
  // ack confirma um pedido que controles pode ter marcado "revogacao_pendente"
  // (em voo). `transportePorChip` resolve o número que DESPACHOU (via registry do
  // supervisor — pode não ser este chip); `jidDoGrupo` lê o jid do grupo do
  // banco. Idempotente: sem item pendente → no-op.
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
    sessionOpen: () => session.operable(),
    remainingBalance: () => remainingBalance({ db: prisma }, accountId, chipId, day()),
    day,
    leaseTtlMs: LEASE_TTL_MS,
    laneLeaseTtlMs: LANE_LEASE_TTL_MS,
    // Pós-ack: publica saldo ao vivo na borda (best-effort).
    onSendOk: () => void publishCurrentBalance(),
    // Pós-ack: dispara revogar-ao-confirmar (C12). Best-effort/idempotente.
    onAckConfirmed: (jobId) =>
      void revokeOnConfirm(revertDeps, accountId, jobId as string).catch((e) =>
        console.error(`[${APP_NAME}] revogar-ao-confirmar ${jobId}`, e),
      ),
    // NotParticipant no envio = prova que o chip saiu do grupo → participa=false
    // (e membership=saiu se nenhum chip restante cobre). Auto-cura sem pull.
    onNotParticipant: (_accountId, groupId) =>
      void withAccount(
        accountId,
        async (tx) => {
          await tx.chipGroup.updateMany({
            where: { chipId, groupId: groupId as string },
            data: { participates: false },
          });
          const stillCovered = await tx.chipGroup.count({
            where: { groupId: groupId as string, participates: true },
          });
          if (stillCovered === 0) {
            await tx.group.update({
              where: { id: groupId as string },
              data: { membership: "left" },
            });
          }
        },
        prisma,
      ).catch((e) => console.error(`[${APP_NAME}] nao-participante ${groupId}`, e)),
    // Pós-reserva: aprende as raias detidas (epoch) p/ o heartbeat renovar o
    // lease com o epoch exato e p/ o leaseGuard refletir posse REAL. Reconcilia
    // o Map ao conjunto detido AGORA (some raias que o owner não detém mais).
    onHeldLanes: (held) => {
      epochByLane.clear();
      for (const { group, epoch } of held) epochByLane.set(group, epoch);
    },
  });

  await session.start();
  heartbeat.start();
  void runner.run(chipSignal);

  return {
    runner,
    session,
    heartbeat,
    transport,
    // A7 — recomputa o piso de cadência ao vivo (passo de rampa / reset diário).
    reconfigureCadence: (cfg) => cadence.configure(chipId, cfg),
    // Botão "Atualizar": fetch + reconcilia + ATUALIZA o estado vivo do runner.
    // Mesma sequência do callback de discovery (reconciliarMembership), por isso
    // o jidCache e as `raias` ficam consistentes (audit #5/#6).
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
      return { groups: upserted.length, reaped };
    },
    stop: async () => {
      // Descer o chip: ABORTA o loop deste runner (cessa consumo), para o
      // heartbeat, e DESTRÓI o socket (sessao.perdeuLease → transport.destroy +
      // estado desconectado) honrando o single-owner/anti split-brain. Sem o
      // abort+destroy o runner zumbi continuaria despachando por um chip
      // desabilitado e o socket Baileys ficaria pendurado.
      acChip.abort();
      heartbeat.stop();
      session.stop();
      unsubReceipts();
      unsubInbound();
      try {
        await session.lostLease();
      } catch (e) {
        console.error(`[${APP_NAME}] parar chip ${chipId}`, e);
      }
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Reaper singleton por conta — loop dirigido por relógio.
// ───────────────────────────────────────────────────────────────────────────
export function startReaper(opts: {
  accountId: string;
  accountTz: string;
  intervalMs: number;
  signal: AbortSignal;
  queue: Queue;
}): { stop: () => void } {
  // Porta de notificações injetada: o varredor de cobertura do reaper emite
  // `grupo_descoberto` (e o ramo pós-envio emite `despacho_incerto`).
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
  return { stop: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// GATING singleton (C3) — promove `aguardando_janela → elegivel` quando a janela
// /espaçamento abre. A LÓGICA é toda da fila (fila.tickGating, espaçamento global
// por rate_key); aqui só a AGENDA (loop por relógio, latência baixa p/ destravar
// o envio). Best-effort por tick; honra o AbortSignal raiz.
// ───────────────────────────────────────────────────────────────────────────
export function startGating(opts: {
  accountId: string;
  queue: Queue;
  intervalMs: number;
  signal: AbortSignal;
}): { stop: () => void } {
  const loop = async (): Promise<void> => {
    while (!opts.signal.aborted) {
      try {
        await opts.queue.tickGating(opts.accountId as AccountId);
      } catch (e) {
        console.error(`[${APP_NAME}] gating`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// SCHEDULER DE COMISSÃO (C9) — puxa o relatório Shopee DA CONTA (ao-vivo +
// validado) e reconcilia em `comissao` (idempotente por conversionId). Só roda
// com chaves da conta ATIVAS (sem chaves → sem afiliado → sem relatório). A
// LÓGICA de reconciliação é pura/idempotente (@divulga/domain); aqui só a AGENDA
// + a puxada paginada. Janela móvel ≤90d (7d cobre last-click). Best-effort.
// ───────────────────────────────────────────────────────────────────────────
export function startCommissionScheduler(opts: {
  accountId: string;
  intervalMs: number;
  signal: AbortSignal;
}): { stop: () => void } {
  const tick = async (): Promise<void> => {
    const cc = await decryptedAccountKeys(opts.accountId);
    if (!cc || cc.state !== "active") return; // sem chaves ativas → sem relatório.

    const shopee = createShopeeFromEnv({ accountKeys: cc.keys, accountKeysState: "active" });
    if (!shopee.account) return; // fachada só-central (defensivo).

    const until = new Date();
    const since = new Date(until.getTime() - 7 * 86_400_000); // janela móvel 7d (≤90d).

    // subId1 → campanha_id interno (mapa inverso append-only). A reconciliação
    // resolve o grupo (subId2) via subid_mapa por dentro.
    const resolveCampaign = async (subId1: string): Promise<string> =>
      (await readSubidCampaignMap(opts.accountId, subId1)) ?? subId1;

    // Puxa ao-vivo e validado. O validado avança o estado ao_vivo→validada e
    // alimenta o balde "fora da plataforma" (total validado vs. atribuído).
    // NB: o validatedReport NÃO tem janela de tempo — ele VARRE TODO o conjunto
    // validado (desde/ate são ignorados nesse modo); a reconciliação é idempotente
    // por conversionId, então re-varrer é seguro.
    for (const mode of ["live", "validado"] as const) {
      const conversions = await shopee.account.pullCommissionReport({ since, until, mode });

      // Pré-resolve o mapa subId1→campanha p/ as conversions desta puxada (o
      // resolver da reconciliação é SÍNCRONO; pré-carrega assíncrono aqui).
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
            console.warn(`[${APP_NAME}] comissão anomalia atribuição`, i),
        },
      );

      // Balde fora-da-plataforma: total do validatedReport vs. atribuído.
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
        console.error(`[${APP_NAME}] scheduler-comissao`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// HEALTH-CHECK SHOPEE (C8) — sonda periódica das chaves da conta. Espelha o
// health-check do router config: decifra na borda + sonda assinada + atualiza o
// estado (ativa→invalida/sem_acesso quando perde acesso EM OPERAÇÃO → notifica),
// e invalida o cache do ShopeeClient da conta. Best-effort; transitório (null)
// não rebaixa. (integracao-shopee §Ciclo de vida "ao conectar E periodicamente".)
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
      // Sonda só faz sentido p/ chaves que podem virar ativas (ativa/sem_acesso).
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
      const newState = realState ?? key.state; // transitório → mantém.
      if (newState === key.state) {
        // só carimba a verificação (sem mudança de estado).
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

      // ativa → não-ativa EM OPERAÇÃO → pausa + notifica.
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
  return { stop: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// C14a — SCHEDULER DO INVITE-CACHE (roteador-de-convite). Popula
// `grupo_invite_cache` (invite code estável) + `grupo.membros_count` lendo, via
// um chip ADMIN VIVO do grupo, groupInviteCode/groupMetadata — e reconcilia o
// `espaco_estimado` de cada convite_link_grupo (Roteador.reconciliarEspaco). O
// clique no redirector é CACHE-ONLY (não fala com zap); este loop é o ÚNICO que
// fala com o transporte ao vivo. Best-effort por grupo (um grupo quebrado não
// trava o tick); debounce por TTL p/ não martelar o socket (leitura = tráfego,
// anti-ban). (roteador-de-convite.md §Conversa com; DESIGN A17/C14a)
// ───────────────────────────────────────────────────────────────────────────

/** type-guard: o transporte vivo também cumpre o port de leitura de grupo? */
function isGroupReader(t: Transport): t is Transport & GroupReaderTransport {
  return (
    typeof (t as Partial<GroupReaderTransport>).readInviteCode === "function" &&
    typeof (t as Partial<GroupReaderTransport>).readGroupMetadata === "function"
  );
}

/**
 * Resolve um leitor de grupo VIVO a partir de um chip ADMIN do grupo. Tenta os
 * chips marcados `is_admin` primeiro; na ausência (bootstrap), cai p/ os que
 * `participa` e descobre o admin pela própria leitura (souAdmin) — gravando o
 * flag p/ os próximos ticks. Devolve null se nenhum chip vivo for admin.
 */
async function resolveAdminReader(
  accountId: string,
  groupId: string,
  jid: string,
  registry: ChipsRegistry,
): Promise<(Transport & GroupReaderTransport) | null> {
  // 1ª escolha: chips já conhecidos como admin (rápido, sem leitura extra).
  const admins = await prisma.chipGroup.findMany({
    where: { groupId, isAdmin: true, canSend: true },
    select: { chipId: true },
  });
  for (const { chipId } of admins) {
    const t = registry.transportOf(chipId);
    if (t && isGroupReader(t)) return t;
  }

  // Bootstrap: ninguém marcado admin (ou os marcados estão mortos). Sonda os chips
  // que participam, testando souAdmin via groupMetadata; grava o flag ao achar.
  const candidates = await prisma.chipGroup.findMany({
    where: { groupId, participates: true, canSend: true },
    select: { chipId: true },
  });
  for (const { chipId } of candidates) {
    const t = registry.transportOf(chipId);
    if (!t || !isGroupReader(t)) continue;
    try {
      const md = await t.readGroupMetadata(jid as Jid);
      // Persiste o que a leitura revelou (admin/não-admin) p/ os próximos ticks.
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
      // chip caiu / leitura falhou → tenta o próximo candidato.
    }
  }
  return null;
}

/**
 * LeitorConviteTransporte (port do domínio) ligado ao registry de chips vivos:
 * casa o `Roteador.reconciliarEspaco` (e o caminho de leitura ao vivo) ao admin
 * resolvido. Usado SÓ no worker — o redirector usa um leitor cache-only.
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
      if (!reader) throw new Error("sem chip admin vivo");
      const md = await reader.readGroupMetadata(jid as Jid);
      if (!md.amAdmin) throw new Error("chip não-admin");
      return reader.readInviteCode(jid as Jid);
    },
    async readMemberCount(groupId) {
      const jid = await groupJid(groupId);
      const reader = await resolveAdminReader(accountId, groupId, jid, registry);
      if (!reader) throw new Error("sem chip admin vivo");
      return (await reader.readGroupMetadata(jid as Jid)).members;
    },
  };
}

export function startInviteCacheScheduler(opts: {
  accountId: string;
  intervalMs: number;
  /** TTL do invite code (revalida code). Default 24h. */
  inviteTtlMs?: number;
  /** TTL da contagem de membros (revalida espaço). Default 5min. */
  membersTtlMs?: number;
  signal: AbortSignal;
  chipsRegistry: ChipsRegistry;
}): { stop: () => void } {
  const inviteTtlMs = opts.inviteTtlMs ?? 24 * 60 * 60 * 1000;
  const membersTtlMs = opts.membersTtlMs ?? 5 * 60 * 1000;
  const notif = createNotifPort(opts.accountId);
  // Um Roteador p/ reusar reconciliarEspaco (idempotente) sobre os links do grupo.
  const reader = createInviteReader(opts.accountId, opts.chipsRegistry);
  const router = new Router({ db: prisma, transport: reader, inviteTtlMs, membersTtlMs });

  const tick = async (): Promise<void> => {
    const now = Date.now();
    // Universo: só os grupos que ALGUM convite_link referencia (os únicos que o
    // roteador roteia), ativos e ainda membros. Os demais não custam leitura.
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
      // Debounce por TTL: cache de invite válido e fresco E contagem fresca → pula.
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
          // Sem chip admin vivo → tombstone (inelegível até reaparecer) + notif.
          await withAccount(
            opts.accountId,
            (tx) =>
              tx.groupInviteCache.upsert({
                where: { groupId: g.id },
                update: { valid: false },
                create: { groupId: g.id, inviteCode: "", readAt: new Date(), valid: false },
              }),
            prisma,
          );
          await notif.emit({ type: "group_without_admin_chip", entityRef: g.id });
          continue;
        }

        const md = await adm.readGroupMetadata(g.jid as Jid);
        if (!md.amAdmin) {
          // O resolvedor já tenta admins; cair aqui = corrida (perdeu admin). Pula.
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
              create: { groupId: g.id, inviteCode: code, readAt: ts, valid: true },
            });
            await tx.group.update({
              where: { id: g.id },
              data: { membersCount: md.members, membersCountReadAt: ts },
            });
          },
          prisma,
        );

        // Reconcilia o espaço estimado de cada link que serve este grupo (a partir
        // do snapshot fresco de membros). Idempotente; fora do caminho do clique.
        const links = await prisma.inviteLinkGroup.findMany({
          where: { groupId: g.id },
          select: { inviteLinkId: true },
        });
        for (const { inviteLinkId } of links) {
          await router.reconcileSpace(opts.accountId, inviteLinkId);
        }
      } catch (e) {
        // Um grupo quebrado não trava o tick.
        console.error(`[${APP_NAME}] invite-cache grupo ${g.id}`, e);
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
  return { stop: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// RAMPA DE AQUECIMENTO (C5/A7) — avança a curva (~7 dias aquecendo→aquecido),
// recomputa `limiteEfetivoHoje`, persiste no saldo do dia e reconfigura a
// cadência do chip vivo. A curva é PURA (curvaAquecimento/diasDecorridos em
// @divulga/domain); aqui só a AGENDA + persistência. A curva avança no máx. 1×/dia
// → tick barato (~60s). Best-effort; chip sem rampa ligada é ignorado.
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
    const window = (await prisma.account.findUnique({ where: { id: opts.accountId } }))
      ?.chipsActiveWindow as { hour_start: number; hour_end: number } | undefined;
    const windowHours = windowHoursOfAccount(window);

    const chips = await prisma.chip.findMany({
      where: { accountId: opts.accountId, state: "active", warmupOn: true },
    });
    for (const chip of chips) {
      if (!chip.rampStart) continue; // rampa ligada mas sem início → ignora.
      const days = daysElapsed(chip.rampStart, now, opts.accountTz);
      const warmed = days >= 7;
      const newLimit = warmed
        ? chip.dailyLimit
        : warmupCurve(days, chip.dailyLimit);

      // Só persiste/recomputa quando o limite efetivo muda (idempotente).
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
      // Reflete no saldo do dia (preserva consumido — só atualiza limite_efetivo).
      await ensureDayBalance({ db: prisma }, opts.accountId, chip.id as ChipId, day, newLimit);
      // A7 — recomputa a cadência do chip vivo (o piso depende do limite do dia).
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
        console.error(`[${APP_NAME}] rampa`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// RESET DIÁRIO (C6/A7) — detecta a virada do dia no FUSO da conta; cria a linha
// de saldo do novo dia (consumido:0), e recomputa a cadência. A LÓGICA
// (garantirSaldoDia/diaNoFuso) já existe; aqui só a AGENDA + a detecção de virada
// (estado em memória `ultimoDia`). O loop do runner reavalia saldo a cada tick,
// então basta a linha existir p/ "acordar consumo". Granularidade de minuto basta.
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
    if (dayStr === lastDay) return; // mesmo dia → no-op.

    const window = (await prisma.account.findUnique({ where: { id: opts.accountId } }))
      ?.chipsActiveWindow as { hour_start: number; hour_end: number } | undefined;
    const windowHours = windowHoursOfAccount(window);

    const chips = await prisma.chip.findMany({
      where: { accountId: opts.accountId, state: "active" },
    });
    for (const chip of chips) {
      // Usa o limiteEfetivoHoje corrente (já reflete o passo de rampa do dia).
      const limit = chip.effectiveLimitToday;
      await ensureDayBalance({ db: prisma }, opts.accountId, chip.id as ChipId, day, limit);
      // A7 — recomputa a cadência do chip vivo p/ o limite do novo dia.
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
        console.error(`[${APP_NAME}] reset-diario`, e);
      }
      await sleep(opts.intervalMs, opts.signal);
    }
  };
  void loop();
  return { stop: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// RELAY singleton — drena a outbox dos producers → fila (at-least-once). A
// idempotência vive na fila (depositar: tombstone + skipDuplicates), então o
// relay re-deposita sem duplicar. Rede de segurança por tick; LISTEN/NOTIFY na
// outbox daria latência baixa. DESIGN producers §4. Honra o AbortSignal raiz.
// ───────────────────────────────────────────────────────────────────────────
export function startRelayOutbox(opts: {
  accountId: string;
  intervalMs: number;
  signal: AbortSignal;
  queue: Queue;
}): () => void {
  const stop = startRelay(
    { db: prisma, queue: opts.queue },
    {
      intervalMs: opts.intervalMs,
      accounts: async () => [opts.accountId],
      onError: (e) => console.error(`[${APP_NAME}] relay`, e),
    },
  );
  // Propaga o abort raiz ao loop interno do relay (que só expõe `parar`).
  opts.signal.addEventListener("abort", stop, { once: true });
  return stop;
}

// ───────────────────────────────────────────────────────────────────────────
// FEEDBACK de disparo — registra UM listener `onTerminal` na MESMA Fila e
// publica o status por grupo do disparo rápido. Resolve grupoId + origem via o
// próprio FeedbackTerminal (batch_id = disparo_id p/ origem disparo_rapido) +
// o grupoId do pedido. Singleton por processo (NÃO por chip).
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
  if (f.source.type !== "quick_blast") return; // só disparo rápido tem /stream/disparos/:id.
  const job = await prisma.job.findUnique({
    where: { jobId: f.job_id as string },
    select: { groupId: true },
  });
  if (!job) return;
  // (a) publica o terminal por-grupo no SSE (a web agrega N/M ao vivo).
  pub.blastTerminal(f.batch_id as string, job.groupId, f.state);
  // (b) A4 — AGREGA e FECHA o lote: recomputa o `disparo.statusAgregado` a partir
  //     dos pedidos do batch e fixa ✅/⚠️/❌ quando TODOS terminam (irmão da
  //     campanha). Sem isto o disparo ficava `enviando` p/ sempre. Idempotente.
  await countBlastTerminal(
    { db: prisma },
    { accountId: f.account_id as string, blastId: f.batch_id as string },
  );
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
export function startCampaignFeedback(opts: {
  accountId: string;
  queue: Queue;
  /** Aplica a reação final ⌛→✅/⚠️/❌ no grupo de entrada (best-effort). Opcional. */
  applyReaction?: (linkStatusId: string, reaction: "check" | "warn" | "x") => void;
}): Unsubscribe {
  return opts.queue.onTerminal((f: TerminalFeedback) => {
    void reactCampaignTerminal(opts, f).catch((e) =>
      console.error(`[${APP_NAME}] feedback campanha`, e),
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
  if (f.source.type !== "campaign") return; // disparo rápido tem outro handler.

  // Resolve produto+ciclo pelo id_pedido (a reserva_cooldown já os carrega; índice
  // @@index([idPedido])). Imutáveis — lidos UMA vez no início.
  const reservation = await prisma.cooldownReservation.findFirst({
    where: { jobId: f.job_id as string },
    select: { canonicalProductId: true, cooldownCycle: true },
  });
  if (!reservation) return; // sem reserva (não é campanha cooldown) → nada a fechar.

  const accountId = f.account_id as string;
  const delivered = f.state === "delivered";

  // (a) PRIMEIRO resolve o ciclo da reserva (CAS idempotente).
  await resolveTerminalReservation({ db: prisma }, {
    accountId,
    jobId: f.job_id as string,
    delivered,
  });

  // (b) DEPOIS contabiliza o terminal e fecha o link-status por agregação.
  const { closed } = await countCampaignTerminal({ db: prisma }, {
    accountId,
    campaignId: f.batch_id as string,
    canonicalProductId: reservation.canonicalProductId,
    cycle: reservation.cooldownCycle,
    delivered,
  });

  // Reação final no zap (best-effort): só quando ESTE terminal FECHOU o link.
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
// SUPERVISOR de chips — sobe/derruba ChipRunners por poll do DB (dev). Um chip
// PRECISA de runner quando está `ativo` OU em pareamento (`qr_pendente`). PROD:
// trocar o poll por LISTEN/NOTIFY do `connect` — // WIRE-PROD.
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

  // Registry exposto p/ os schedulers (rampa/reset → recompute cadência; reverter
  // → revoke pelo número que despachou). Lê o Map vivo por closure.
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

        // SOBE os que faltam. Cada boot em seu PRÓPRIO try/catch: um chip
        // quebrado (auth corrompido etc.) NÃO bloqueia o boot dos demais nem a
        // fase DESCE deste tick.
        for (const c of want) {
          const existing = active.get(c.id);
          if (existing) {
            // Runner VIVO mas em estado TERMINAL (deslogado/estacionado) = ZUMBI:
            // não recupera sozinho. Só o derruba p/ recriar fresco (que emite QR
            // novo) QUANDO o usuário pediu re-pareamento (DB=qr_pendente, via
            // botão Connect). Senão (deslogado parado, sem pedido) deixa quieto —
            // "não auto-resolve". Sem isto, logout→Connect nunca mostra QR: o
            // zumbi fica no mapa e o `continue` bloqueia o re-boot.
            const st = existing.session.currentState();
            const zombieRequestingQr =
              (st === "logged_out" || st === "parked") &&
              c.sessionState === "qr_pending";
            if (!zombieRequestingQr) continue;
            active.delete(c.id);
            await existing.stop();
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
                // C12 — reverter resolve o transporte do número que despachou
                // pelo registry vivo (pode não ser o chip que recebeu o ack).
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
      // DESCE os que saíram (disable/archive/logout terminal). FORA do try da
      // fase SOBE: o teardown de um chip que saiu nunca depende do sucesso do
      // boot/poll. Só roda se o poll deste tick teve sucesso (querSet definido).
      if (wantSet) {
        for (const [id, h] of [...active]) {
          if (!wantSet.has(id)) {
            active.delete(id);
            await h.stop();
          }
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

// SCHEDULER DE GC — janela rolante de 30 dias dos eventos de métrica (LGPD +
// escala). DELETE simples (volume modesto; partição só se a escala exigir). NÃO
// toca grupo_membro (é estado atual, não série temporal). Conta-escopado.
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
// iniciarOrquestracao — sobe TODOS os loops com 1 AbortSignal raiz + 1 Fila
// compartilhada + 1 PublicadorSse. ORDEM DE BOOT (deps ↓):
//   1. relay (outbox→fila)  2. feedback (onTerminal)  3. reaper  4. supervisor.
// Desligamento em ordem inversa. DESIGN §4.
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

  // UMA Fila p/ todos (onTerminal in-memory por instância: ack do chip e o
  // feedback de disparo TÊM de compartilhar a mesma instância).
  const queue = createQueue({ db: prisma });

  // SUPERVISOR primeiro: os schedulers (rampa/reset) e o adaptador de reação (A6)
  // dependem do seu `registry` p/ alcançar um chip vivo. O loop interno só começa
  // a subir chips de forma assíncrona, então criá-lo aqui é seguro.
  const sup = startChipsSupervisor({
    accountId,
    accountTz,
    keys,
    intervalMs: 2_500,
    signal,
    publisher,
    queue,
  });

  // C11/C12 — PUBLICA os handles vivos (Fila real + registry de chips) p/ a borda
  // da api alcançar no all-in-one (reverter: cancelar pendentes + revoke enviados).
  publishRuntimeControls(accountId, queue, sup.registry);

  // A6 — adaptador de REAÇÃO compartilhado: linkStatusId → (messageId,key,jid de
  // entrada) → react ✅/⚠️/❌ pelo transporte de QUALQUER chip vivo no grupo de
  // entrada (todos veem o mesmo grupo). Best-effort: nunca propaga throw.
  const applyReaction = (linkStatusId: string, reaction: FinalReaction): void => {
    void applyFinalReaction(accountId, sup.registry, linkStatusId, reaction).catch((e) =>
      console.error(`[${APP_NAME}] aplicar-reacao ${linkStatusId}`, e),
    );
  };

  // 1. RELAY — pedidos já gravados pela api fluem p/ a fila.
  const stopRelay = startRelayOutbox({ accountId, intervalMs: 1_000, signal, queue });

  // 2. FEEDBACK DISPARO — registra onTerminal ANTES de qualquer envio.
  const stopFeedback = startBlastFeedback({ accountId, publisher, queue });

  // 2b. FEEDBACK CAMPANHA — MESMA Fila/onTerminal, filtra origem=campanha: fecha
  //     reserva_cooldown (definitiva|liberada) + agrega o campanha_link_status
  //     (✅ só quando TODOS entregam, ⚠️ parcial, ❌ nenhum) e aplica a reação
  //     final no grupo de entrada (A6).
  const stopCampaignFeedback = startCampaignFeedback({ accountId, queue, applyReaction });

  // 3. REAPER — recupera leases órfãos / fecha incertos + varre cobertura
  //    (aguardando_cobertura → grupo_descoberto; A5 JÁ ligado dentro de reaper.tick).
  const reaper = startReaper({ accountId, accountTz, intervalMs: 5_000, signal, queue });

  // 4. GATING (C3) — promove aguardando_janela → elegivel (latência baixa).
  const stopGating = startGating({ accountId, queue, intervalMs: 1_000, signal });

  // 5. RAMPA (C5/A7) — avança a curva de aquecimento + recomputa limite/cadência.
  const stopRamp = startWarmupRamp({
    accountId,
    accountTz,
    intervalMs: 60_000,
    signal,
    chipsRegistry: sup.registry,
  });

  // 6. RESET DIÁRIO (C6/A7) — cria a linha de saldo na virada do dia + cadência.
  const stopReset = startDailyReset({
    accountId,
    accountTz,
    intervalMs: 60_000,
    signal,
    chipsRegistry: sup.registry,
  });

  // 7. HEALTH-CHECK SHOPEE (C8) — sonda periódica das chaves da conta (~6h).
  const stopHealthShopee = startShopeeHealthCheck({
    accountId,
    intervalMs: 6 * 60 * 60 * 1000,
    signal,
  });

  // 8. SCHEDULER DE COMISSÃO (C9) — puxa relatório + reconcilia (~30min).
  const stopCommission = startCommissionScheduler({
    accountId,
    intervalMs: 30 * 60 * 1000,
    signal,
  });

  // 9. SCHEDULER DO INVITE-CACHE (C14a) — popula grupo_invite_cache + membros via
  //    chip admin vivo e reconcilia o espaço estimado dos links (~5min; debounce
  //    real é por-grupo via TTL). Depende do registry vivo do supervisor.
  const stopInviteCache = startInviteCacheScheduler({
    accountId,
    intervalMs: 5 * 60 * 1000,
    signal,
    chipsRegistry: sup.registry,
  });

  // GC — janela rolante de 30d dos eventos de métrica (LGPD + escala). Roda no
  // boot e a cada 6h.
  const stopGc = startGcScheduler({
    accountId,
    intervalMs: 6 * 60 * 60 * 1000,
    signal,
  });

  console.log(`[${APP_NAME}] orquestração iniciada (conta=${accountId}, fuso=${accountTz})`);

  return {
    queue,
    stop: async () => {
      // ordem inversa do boot.
      clearRuntimeControls(accountId); // C11 — handles vivos saem do registro.
      await sup.stop();
      stopGc.stop();
      stopInviteCache.stop();
      stopCommission.stop();
      stopHealthShopee.stop();
      stopReset.stop();
      stopRamp.stop();
      stopGating.stop();
      reaper.stop();
      stopCampaignFeedback();
      stopFeedback();
      stopRelay();
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// A6 — aplica a reação FINAL (✅/⚠️/❌) na mensagem do grupo de entrada que
// originou um link-status. Resolve messageId+key+jid de entrada do
// campanha_link_status + conta/fonteConfig; reage pelo transporte de QUALQUER
// chip vivo (todos veem o mesmo grupo de entrada). Best-effort.
// ───────────────────────────────────────────────────────────────────────────
async function applyFinalReaction(
  accountId: string,
  registry: ChipsRegistry,
  linkStatusId: string,
  reaction: FinalReaction,
): Promise<void> {
  const cls = await prisma.campaignLinkStatus.findUnique({
    where: { id: linkStatusId },
    select: { messageId: true, key: true, campaign: { select: { sourceConfig: true } } },
  });
  if (!cls) return;

  // jid do grupo de entrada: por-campanha (fonteConfig) ?? central (conta).
  const cfg = cls.campaign.sourceConfig as { entry_group_jid?: string } | null;
  let entryJid = cfg?.entry_group_jid;
  if (!entryJid) {
    const account = await prisma.account.findUnique({
      where: { id: accountId },
      select: { entryGroupJid: true },
    });
    entryJid = account?.entryGroupJid ?? undefined;
  }
  if (!entryJid) return; // sem grupo de entrada conhecido → nada a reagir.

  // Qualquer chip vivo serve (todos no mesmo grupo de entrada).
  const live = registry.all()[0];
  if (!live) return; // nenhum chip vivo p/ reagir agora.

  await live.handle.transport.react(
    entryJid as Jid,
    cls.messageId as MessageId,
    EMOJI[reaction],
    cls.key, // key crua inteira (fromMe+participant exatos p/ a web)
  );
}

// ───────────────────────────────────────────────────────────────────────────
// Entrypoint dev STANDALONE — sobe só os loops (sem api/SSE local; publicador
// no-op). O all-in-one (api + loops, SseBus compartilhado) vive em
// apps/api/src/dev.ts. Em prod este entry é o worker singleton (// WIRE-PROD:
// publicador = adaptador Redis).
// ───────────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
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
    console.error(`[${APP_NAME}] falha no bootstrap`, e);
    process.exit(1);
  });
}
