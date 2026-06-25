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

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { criarFila } from "@divulga/queue";
import {
  criarTransporte,
  criarEchoGuard,
  prismaEchoStore,
  type TransporteEtiquetado,
} from "@divulga/transport";
import {
  comporHero,
  criarShopeeDoEnv,
  lerSubidCampanhaMapa,
  parsearRefImagem,
  sondarChavesConta,
  transporteFetch,
  type HeroComposto,
} from "@divulga/shopee";
import {
  chavesContaDecifradas,
  invalidarShopeeConta,
  shopeeDaConta,
} from "./shopee-conta.js";
import {
  limparRuntimeControles,
  publicarRuntimeControles,
  runtimeControlesDaConta,
} from "./controles-runtime.js";
import {
  decrypt,
  decryptChipAuth,
  encryptChipAuth,
  hashPseudonimo,
  keyProviderFromEnv,
  type ChipAuthState,
  type EncryptedBlob,
  type KeyProvider,
} from "@divulga/crypto";
import type {
  AuthStore,
  Jid,
  MessageId,
  ChipId as ChipIdContrato,
  FeedbackTerminal,
  GroupsEvento,
  InboundEvento,
  ReceiptsEvento,
  SendContent,
  Transport,
  LeitorGrupoTransport,
} from "@divulga/contracts";
// Ids no sabor que os objetos da fila/domínio carregam (casa sem casts).
import type { ContaId, ChipId, Fila, GrupoId, Unsubscribe } from "@divulga/queue";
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
  curvaAquecimento,
  diasDecorridos,
  iniciarRelay,
  onInbound,
  carregarCampanhaPorGrupoEntrada,
  criarWrapperPort,
  revogarAoConfirmar,
  contabilizarTerminalCampanha,
  contabilizarTerminalDisparo,
  resolverReservaTerminal,
  persistirRecibos,
  reconciliarComissao,
  registrarComissaoForaPlataforma,
  emitir,
  resolver,
  Roteador,
  type CadenciaConfig,
  type InboundMsg,
  type PipelineDeps,
  type ReacaoFinal,
  type ReverterDeps,
  type NotificacoesPort,
  type LeitorConviteTransporte,
} from "@divulga/domain";

export const APP_NAME = "@divulga/workers";

// Borda das chaves Shopee da conta (decifra + monta o client real). Re-exportado
// p/ a api (acionadores) usar a MESMA resolução por-conta. (C7)
export {
  chavesContaDecifradas,
  shopeeDaConta,
  invalidarShopeeConta,
  type ChavesContaDecifradas,
  type EstadoChaveConta,
} from "./shopee-conta.js";

// Ponte de runtime dos CONTROLES (reverter): handles vivos (Fila + registry) que
// a borda da api alcança no all-in-one. (C11/C12)
export {
  publicarRuntimeControles,
  limparRuntimeControles,
  runtimeControlesDaConta,
  type RuntimeControles,
} from "./controles-runtime.js";

const LEASE_TTL_MS = 30_000;
const LEASE_RAIA_TTL_MS = 120_000; // ≥ 3–4× o piso de cadência típico

// Mapa de reação (link-status) → emoji do wire. ⌛ na chegada; ✅/⚠️/❌ no fecho.
const EMOJI: Record<"ampulheta" | ReacaoFinal, string> = {
  ampulheta: "⌛", // ⌛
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
// Bootstrap de um ChipRunner ligado ao Transport real.
// ───────────────────────────────────────────────────────────────────────────
export interface RunnerHandle {
  runner: ChipRunner;
  sessao: SessaoChip;
  heartbeat: HeartbeatRaia;
  transport: TransporteEtiquetado;
  /** Recomputa a cadência do chip vivo (A7: passo de rampa / reset diário). */
  reconfigurarCadencia: (cfg: CadenciaConfig) => void;
  /**
   * Botão "Atualizar": re-fetch + reconcilia + atualiza o estado VIVO do runner
   * (raias + jidCache), não só o banco — senão grupo novo/reapado não chega ao
   * roteamento até o próximo discovery. §refresh-membros (audit #5/#6).
   */
  ressincronizarMembership: () => Promise<{ grupos: number; reaped: number }>;
  parar: () => Promise<void>;
}

// ───────────────────────────────────────────────────────────────────────────
// RegistryChips — port MÍNIMO que o supervisor expõe p/ os schedulers
// (rampa/reset/reação) alcançarem um chip VIVO: resolver seu transporte (revoke/
// react) e recomputar sua cadência (A7). Sem isto os schedulers só tocariam o DB
// e o runtime do chip ficaria defasado até o próximo boot.
// ───────────────────────────────────────────────────────────────────────────
export interface RegistryChips {
  handle(chipId: string): RunnerHandle | undefined;
  transporteDe(chipId: string): Transport | null;
  todos(): Array<{ chipId: string; handle: RunnerHandle }>;
}

// Deps de PIPELINE da ingestão por CONTA: Shopee real JÁ com as chaves da conta
// (C7 — memoizado por contaId, TTL curto), Prisma + notif. Sem isto a ingestão
// resolveria com a fachada só-central e `converterAfiliado` nunca geraria link
// real. Notif liga a porta da conta (chaves_shopee/resolucao_indisponivel).
async function pipelineDepsDaConta(contaId: string): Promise<PipelineDeps> {
  return {
    shopee: await shopeeDaConta(contaId),
    db: prisma,
    notif: criarNotifPort(contaId),
    // CLICK-TRACKING: embrulha o link real do produto no redirect_wrapper → o
    // link do post vira a URL curta `/r/:slug` (slug curto inadivinhável =
    // chave; get-or-create idempotente por campanha×grupo, dentro de withConta/RLS).
    wrapper: criarWrapperPort({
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
function ligarResolucaoThumbnail(
  transport: { send: BaileysTransporteSend },
  chipId: string,
): void {
  // Cache por (url,mode,bg) → Promise<HeroComposto|null>: dedup do fan-out do
  // mesmo produto (N grupos) e dos reenvios determinísticos.
  const memo = new Map<string, Promise<HeroComposto | null>>();
  const sendOriginal = transport.send.bind(transport);

  transport.send = async (jid: Jid, content: SendContent, messageId: MessageId) => {
    const ref = content.previa?.imagem;
    if (ref && !content.previa?.hero) {
      const { url, mode, bg } = parsearRefImagem(ref);
      const chave = `${url}|${mode}|${bg}`;
      let p = memo.get(chave);
      if (!p) {
        p = comporHero(url, mode, bg).catch((e) => {
          console.warn(`[${APP_NAME}] hero chip ${chipId} (${url})`, e);
          return null;
        });
        memo.set(chave, p);
      }
      const hero = await p;
      if (hero) {
        // Anexa sem mutar o post persistido: spread raso da prévia.
        content = {
          ...content,
          previa: {
            ...content.previa,
            hero: {
              imagem: hero.image,
              thumb: hero.thumb,
              largura: hero.width,
              altura: hero.height,
            },
          },
        };
      }
    }
    return sendOriginal(jid, content, messageId);
  };
}

type BaileysTransporteSend = (
  jid: Jid,
  content: SendContent,
  messageId: MessageId,
) => Promise<import("@divulga/contracts").SendAck>;

/** Horas da janela ativa de chips da conta (base do piso de cadência). */
function janelaHorasDaConta(
  janela: { hora_ini: number; hora_fim: number } | null | undefined,
): number {
  return janela ? Math.max(1, janela.hora_fim - janela.hora_ini) : 24;
}

/**
 * A7 — monta a `CadenciaConfig` de um chip p/ um limite efetivo do dia. O MESMO
 * efeito que o boot, a rampa e o reset disparam (extraído p/ não divergir).
 */
function cadenciaConfigDeChip(
  chip: { jitterMinMs?: number; jitterMaxMs?: number } | null,
  janelaHoras: number,
  limiteEfetivoDia: number,
): CadenciaConfig {
  return {
    janelaAtivaHoras: janelaHoras,
    limiteEfetivoDia,
    jitterMinMs: chip?.jitterMinMs ?? 1000,
    jitterMaxMs: chip?.jitterMaxMs ?? 5000,
  };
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
  /**
   * Resolve o transporte de QUALQUER chip vivo (revogar-ao-confirmar precisa do
   * número que despachou, não necessariamente este). Opcional — sem ele o
   * revoke vira no-op "nao_acionavel". Fiado pelo supervisor com seu registry.
   */
  transportePorChip?: (chipId: string) => Transport | null;
}

// ── MEMBERSHIP — reconciliação + reaper + delta (refresh de membros) ─────────
// Salt POR CONTA (cache de processo) p/ hashPseudonimo das identidades de membro.
// Lido 1× de Conta.metricaSalt. Sem salt → tracking de membro degradado (pula).
const saltCache = new Map<string, string>();
async function saltDaConta(contaId: string): Promise<string> {
  const cached = saltCache.get(contaId);
  if (cached) return cached;
  const conta = await prisma.conta.findUnique({
    where: { id: contaId },
    select: { metricaSalt: true },
  });
  const salt = conta?.metricaSalt ?? "";
  if (salt) saltCache.set(contaId, salt);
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
function deltaInedito(chave: string, agora: number): boolean {
  const visto = dedupDelta.get(chave);
  if (visto != null && agora - visto < DEDUP_DELTA_MS) return false;
  dedupDelta.set(chave, agora);
  if (dedupDelta.size > 5_000) {
    for (const [k, t] of dedupDelta) {
      if (agora - t > DEDUP_DELTA_MS) dedupDelta.delete(k);
    }
  }
  return true;
}

// Reconciliação por DIFERENÇA DE CONJUNTOS a partir de um snapshot COMPLETO
// (groupFetchAllParticipating): upsert dos presentes (membership=ativo, count
// absoluto + carimbo de frescor) E reaper dos ausentes (este chip saiu →
// participa=false; sem NENHUM chip cobrindo → membership=saiu). O reaper só roda
// em snapshot NÃO-VAZIO — um fetch vazio/transitório jamais zera a cobertura.
async function reconciliarMembershipDb(
  contaId: string,
  chipId: string,
  grupos: GroupsEvento,
): Promise<{ grupos: Array<{ id: string; jid: string }>; reaped: number }> {
  const salt = await saltDaConta(contaId);
  return withConta(
    contaId,
    async (tx) => {
      const presentes = new Set<string>();
      const out: Array<{ id: string; jid: string }> = [];
      const agora = new Date();
      for (const g of grupos) {
        const grupo = await tx.grupo.upsert({
          where: { contaId_jid: { contaId, jid: g.jid } },
          // UPDATE NÃO toca membership: preserva curado/cheio/inelegivel já
          // definidos (a promoção saiu/descoberto→ativo é condicional abaixo).
          // CREATE nasce 'ativo'. (audit #1: não rebaixar a curadoria do usuário.)
          update: {
            subject: g.subject,
            ...(g.membros != null && g.membros > 0
              ? { membrosCount: g.membros, membrosCountLidoEm: agora }
              : {}),
          },
          create: {
            contaId,
            jid: g.jid,
            subject: g.subject,
            membership: "ativo",
            ...(g.membros != null && g.membros > 0
              ? { membrosCount: g.membros, membrosCountLidoEm: agora }
              : {}),
          },
        });
        // Reentrou no grupo (ou recém-descoberto) → promove a 'ativo'; NUNCA
        // rebaixa curado/cheio/inelegivel.
        if (grupo.membership === "descoberto" || grupo.membership === "saiu") {
          await tx.grupo.update({
            where: { id: grupo.id },
            data: { membership: "ativo" },
          });
        }
        await tx.chipGrupo.upsert({
          where: { chipId_grupoId: { chipId, grupoId: grupo.id } },
          update: { participa: true },
          create: { chipId, grupoId: grupo.id, contaId, participa: true },
        });
        presentes.add(g.jid);
        out.push({ id: grupo.id, jid: g.jid });

        // ── DIFF DE MEMBROS (join/left por diferença de conjuntos) ──
        // Só com lista REAL de participantes (um fetch sem lista NÃO zera o
        // conjunto). atual = hashes do snapshot; existente = grupo_membro.
        // Cold-start (existente vazio) = baseline: semeia SEM gerar join.
        const lista = g.participantes;
        if (salt && Array.isArray(lista) && lista.length > 0) {
          const atual = new Set(lista.map((p) => hashPseudonimo(salt, p)));
          const rows = await tx.grupoMembro.findMany({
            where: { grupoId: grupo.id },
            select: { userHash: true },
          });
          const existente = new Set(rows.map((r) => r.userHash));
          const coldStart = existente.size === 0;
          const entraram = [...atual].filter((h) => !existente.has(h));
          const sairam = [...existente].filter((h) => !atual.has(h));
          if (!coldStart && entraram.length > 0) {
            await tx.membroEvento.createMany({
              data: entraram.map((h) => ({
                contaId, grupoId: grupo.id, userHash: h, acao: "entrou" as const, ts: agora,
              })),
            });
          }
          if (!coldStart && sairam.length > 0) {
            await tx.membroEvento.createMany({
              data: sairam.map((h) => ({
                contaId, grupoId: grupo.id, userHash: h, acao: "saiu" as const, ts: agora,
              })),
            });
          }
          if (entraram.length > 0) {
            await tx.grupoMembro.createMany({
              data: entraram.map((h) => ({ contaId, grupoId: grupo.id, userHash: h })),
              skipDuplicates: true,
            });
          }
          if (sairam.length > 0) {
            await tx.grupoMembro.deleteMany({
              where: { grupoId: grupo.id, userHash: { in: sairam } },
            });
          }
          // membros_count = COUNT(grupo_membro) — fonte ÚNICA (a UNIÃO real entre
          // chips, não a visão de 1 chip via atual.size). Mesma fonte do push →
          // os dois escritores convergem (audit #1/#2).
          const total = await tx.grupoMembro.count({ where: { grupoId: grupo.id } });
          await tx.grupo.update({
            where: { id: grupo.id },
            data: { membrosCount: total, membrosCountLidoEm: agora },
          });
        }
      }
      let reaped = 0;
      if (presentes.size > 0) {
        const ausentes = await tx.chipGrupo.findMany({
          where: {
            chipId,
            participa: true,
            grupo: { contaId, jid: { notIn: [...presentes] } },
          },
          select: { grupoId: true },
        });
        for (const cg of ausentes) {
          await tx.chipGrupo.update({
            where: { chipId_grupoId: { chipId, grupoId: cg.grupoId } },
            data: { participa: false },
          });
          const aindaCoberto = await tx.chipGrupo.count({
            where: { grupoId: cg.grupoId, participa: true },
          });
          if (aindaCoberto === 0) {
            await tx.grupo.update({
              where: { id: cg.grupoId },
              data: { membership: "saiu" },
            });
          }
          reaped += 1;
        }
      }
      return { grupos: out, reaped };
    },
    prisma,
    { timeout: 60_000, maxWait: 5_000 }, // reconcile grande não pode estourar 5s
  );
}

// Botão "Atualizar" (e pega grupo novo): re-fetch COMPLETO por chip vivo +
// reconcilia (com reaper). Awaitable, devolve resumo, recalcula a atribuição no
// fim para o roteador refletir grupos novos/reapados. No-op se a orquestração
// não roda NESTE processo (deploy split).
export async function ressincronizarGruposDaConta(
  contaId: string,
): Promise<{ chips: number; grupos: number; reaped: number }> {
  const rt = runtimeControlesDaConta(contaId);
  if (!rt) return { chips: 0, grupos: 0, reaped: 0 };
  let chips = 0;
  let grupos = 0;
  let reaped = 0;
  // Delega ao runner VIVO de cada chip: ele faz fetch + reconcilia + atualiza o
  // próprio estado (raias + jidCache), não só o banco (audit #5/#6). Chip sem
  // socket vivo / fetch que falha → ressincronizarChip rejeita/null → pula (NÃO
  // reapa por engano). `grupos` soma por chip (cosmético no toast).
  for (const chipId of rt.todosOsChips()) {
    const r = await rt.ressincronizarChip(chipId).catch(() => null);
    if (!r) continue;
    chips += 1;
    grupos += r.grupos;
    reaped += r.reaped;
  }
  return { chips, grupos, reaped };
}

export async function iniciarChip(opts: IniciarChipOpts): Promise<RunnerHandle> {
  const { contaId, chipId, fusoConta, keys, sinal, fila } = opts;
  const pub = opts.publicador ?? PUBLICADOR_NOOP;
  const despachoStore = new DespachoStore({ db: prisma });
  const atribuidor = new Atribuidor({ db: prisma });
  // C2 — echo-guard DURÁVEL (chip_outbound_durable): sobrevive a restart, então
  // a msg fromMe deste chip nunca re-vira ingestão. `marcar` é idempotente por
  // PK [chip_id,message_id]; o reenvio determinístico continua no-op.
  const echoGuard = criarEchoGuard(prismaEchoStore({ db: prisma, contaId }));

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

  // REAL-ONLY: o transporte é SEMPRE o Baileys real (sem toggle, sem fake).
  const transport = criarTransporte({
    authStore: criarAuthStore(chipId, keys),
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
  ligarResolucaoThumbnail(transport, chipId);

  // RECIBOS (§3) — onReceipts é per-chip (transporte etiquetado). O recibo NÃO
  // muda estado de sessão, então é ligado AQUI direto no transporte (fora da
  // SessaoChip). persistirRecibos faz upsert idempotente por participante; o
  // callback é best-effort (try/catch) p/ que um recibo nunca derrube o runner.
  const unsubRecibos = transport.onReceipts((recibos: ReceiptsEvento) => {
    // Salt lido por-evento (cacheado quando não-vazio) — NÃO congelado no boot,
    // p/ não ficar preso em "" se o salt for provisionado depois (audit #9). Sem
    // salt → não persiste (não pseudonimiza com chave pública), igual membership.
    void (async () => {
      const salt = await saltDaConta(contaId);
      if (!salt) return;
      await persistirRecibos(
        { db: prisma, hashUser: (lid) => hashPseudonimo(salt, lid) },
        contaId,
        recibos,
      );
    })().catch((e) => console.error(`[${APP_NAME}] recibos chip ${chipId}`, e));
  });

  // C1 — INGESTÃO (§5). Espelha o padrão recibos: assina o hook cru `onInbound`
  // do transporte e delega a LÓGICA pronta `onInbound` (domínio). O echo-guard
  // durável vira o `ehEco`; o react ⌛/✅/⚠️/❌ sai pelo transporte DESTE chip
  // (dono do socket no grupo de entrada). A campanha-alvo é resolvida pelo
  // grupo de entrada (carregarCampanhaPorGrupoEntrada). Best-effort: um inbound
  // nunca derruba o runner.
  const unsubInbound = transport.onInbound((e: InboundEvento) => {
    const msg: InboundMsg = {
      contaId: contaId as ContaId,
      grupoEntradaJid: e.group_jid as string,
      messageId: e.message_id as string,
      key: e.key,
      texto: e.text,
      chipId,
    };
    // Resolve as deps por-conta NO MOMENTO do inbound: o shopee carrega as chaves
    // DA CONTA (memoizado, TTL curto) → converterAfiliado gera link real. (C7)
    void pipelineDepsDaConta(contaId)
      .then((pipelineDeps) =>
        onInbound(
          {
            ...pipelineDeps,
            carregarCampanhaPorGrupoEntrada: (cid, jid) =>
              carregarCampanhaPorGrupoEntrada(prisma, cid, jid),
            ehEco: (cid, mid) => echoGuard.ehNosso(cid as ChipIdContrato, mid as MessageId),
            aplicarReact: async (m, reacao) => {
              await transport.react(
                m.grupoEntradaJid as Jid,
                m.messageId as MessageId,
                EMOJI[reacao],
                m.key, // key crua inteira (fromMe+participant exatos p/ a web)
              );
            },
          },
          msg,
        ),
      )
      .catch((err) => console.error(`[${APP_NAME}] inbound chip ${chipId}`, err));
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
      // Reconciliação por DIFERENÇA (upsert presentes + reaper ausentes + carimbo
      // de frescor), a MESMA reusada pelo botão "Atualizar". §refresh-membros.
      const { grupos: upserted } = await reconciliarMembershipDb(
        contaId,
        chipId,
        grupos,
      );
      // ponte de brand: jid é Zod-branded; o cache/`send` usam o brand manual de
      // contracts — mesmo string em runtime.
      for (const g of upserted) jidCache.set(g.id, g.jid as unknown as Jid);
      await atribuidor.recalcular(contaId);
      raias = await atribuidor.raiasDoChip(contaId, chipId);
    },
    aplicarMembrosDelta: async (e) => {
      // EVENT-DRIVEN: push de entrar/sair → grava membro_evento (log) + atualiza o
      // conjunto materializado (grupo_membro) + membros_count. Zero query ao
      // WhatsApp. Dedup de pool (1×/evento). A recalibração do absoluto fica por
      // conta do reconcile (connect/Atualizar), não de um pull aqui.
      const agora = Date.now();
      const chave = `${e.jid}|${e.autor}|${[...e.participantes].sort().join(",")}|${e.delta}`;
      if (!deltaInedito(chave, agora)) return;
      const salt = await saltDaConta(contaId);
      if (!salt || e.participantes.length === 0) return;
      const grupo = await withConta(
        contaId,
        (tx) =>
          tx.grupo.findUnique({
            where: { contaId_jid: { contaId, jid: e.jid } },
            select: { id: true },
          }),
        prisma,
      );
      if (!grupo) return; // grupo ainda não descoberto
      const grupoId = grupo.id;
      const hashes = e.participantes.map((p) => hashPseudonimo(salt, p));
      const acao = e.delta > 0 ? ("entrou" as const) : ("saiu" as const);
      const ts = new Date();
      await withConta(
        contaId,
        async (tx) => {
          await tx.membroEvento.createMany({
            data: hashes.map((h) => ({ contaId, grupoId, userHash: h, acao, ts })),
          });
          // change = nº REAL de linhas mudadas em grupo_membro (não o tamanho do
          // payload: createMany skipDuplicates pode inserir menos; deleteMany pode
          // achar 0). É o delta verdadeiro do conjunto.
          let change: number;
          if (acao === "entrou") {
            const r = await tx.grupoMembro.createMany({
              data: hashes.map((h) => ({ contaId, grupoId, userHash: h })),
              skipDuplicates: true,
            });
            change = r.count;
          } else {
            const r = await tx.grupoMembro.deleteMany({
              where: { grupoId, userHash: { in: hashes } },
            });
            change = -r.count;
          }
          // membros_count INCREMENTAL pelo change real — NÃO COUNT absoluto: se
          // grupo_membro ainda não foi semeado por um reconcile, COUNT zeraria o
          // valor real (audit #5/#14). Ancorado em COUNT pelo reconcile, ambos
          // convergem. Como change ≤ linhas existentes, nunca fica negativo.
          if (change !== 0) {
            await tx.grupo.update({
              where: { id: grupoId },
              data: { membrosCount: { increment: change } },
            });
          }
        },
        prisma,
      );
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
  const janelaHoras = janelaHorasDaConta(janela);
  const limiteEfetivo = chipRow?.limiteEfetivoHoje ?? 200;
  cadencia.configurar(chipId, cadenciaConfigDeChip(chipRow, janelaHoras, limiteEfetivo));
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

  // C12 — REVOGAR-AO-CONFIRMAR. Deps de controles/reverter p/ o hook pós-ack: o
  // ack confirma um pedido que controles pode ter marcado "revogacao_pendente"
  // (em voo). `transportePorChip` resolve o número que DESPACHOU (via registry do
  // supervisor — pode não ser este chip); `jidDoGrupo` lê o jid do grupo do
  // banco. Idempotente: sem item pendente → no-op.
  const reverterDeps: ReverterDeps = {
    db: prisma,
    fila: { cancelar: (cid, alvo) => fila.cancelar(cid as ContaId, alvo) },
    transportePorChip: (cid) => opts.transportePorChip?.(cid) ?? null,
    jidDoGrupo: async (grupoId) => {
      const g = await prisma.grupo.findUnique({
        where: { id: grupoId },
        select: { jid: true },
      });
      return g?.jid ?? null;
    },
    notif: criarNotifPort(contaId),
  };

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
    // Pós-ack: dispara revogar-ao-confirmar (C12). Best-effort/idempotente.
    aoConfirmarAck: (idPedido) =>
      void revogarAoConfirmar(reverterDeps, contaId, idPedido as string).catch((e) =>
        console.error(`[${APP_NAME}] revogar-ao-confirmar ${idPedido}`, e),
      ),
    // NotParticipant no envio = prova que o chip saiu do grupo → participa=false
    // (e membership=saiu se nenhum chip restante cobre). Auto-cura sem pull.
    aoNaoParticipante: (_cid, grupoId) =>
      void withConta(
        contaId,
        async (tx) => {
          await tx.chipGrupo.updateMany({
            where: { chipId, grupoId: grupoId as string },
            data: { participa: false },
          });
          const aindaCoberto = await tx.chipGrupo.count({
            where: { grupoId: grupoId as string, participa: true },
          });
          if (aindaCoberto === 0) {
            await tx.grupo.update({
              where: { id: grupoId as string },
              data: { membership: "saiu" },
            });
          }
        },
        prisma,
      ).catch((e) => console.error(`[${APP_NAME}] nao-participante ${grupoId}`, e)),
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
    // A7 — recomputa o piso de cadência ao vivo (passo de rampa / reset diário).
    reconfigurarCadencia: (cfg) => cadencia.configurar(chipId, cfg),
    // Botão "Atualizar": fetch + reconcilia + ATUALIZA o estado vivo do runner.
    // Mesma sequência do callback de discovery (reconciliarMembership), por isso
    // o jidCache e as `raias` ficam consistentes (audit #5/#6).
    ressincronizarMembership: async () => {
      const snap = await transport.lerGruposParticipando();
      const { grupos: upserted, reaped } = await reconciliarMembershipDb(
        contaId,
        chipId,
        snap,
      );
      for (const g of upserted) jidCache.set(g.id, g.jid as unknown as Jid);
      await atribuidor.recalcular(contaId);
      raias = await atribuidor.raiasDoChip(contaId, chipId);
      return { grupos: upserted.length, reaped };
    },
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
      unsubInbound();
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
// GATING singleton (C3) — promove `aguardando_janela → elegivel` quando a janela
// /espaçamento abre. A LÓGICA é toda da fila (fila.tickGating, espaçamento global
// por rate_key); aqui só a AGENDA (loop por relógio, latência baixa p/ destravar
// o envio). Best-effort por tick; honra o AbortSignal raiz.
// ───────────────────────────────────────────────────────────────────────────
export function iniciarGating(opts: {
  contaId: string;
  fila: Fila;
  intervaloMs: number;
  sinal: AbortSignal;
}): { parar: () => void } {
  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await opts.fila.tickGating(opts.contaId as ContaId);
      } catch (e) {
        console.error(`[${APP_NAME}] gating`, e);
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// SCHEDULER DE COMISSÃO (C9) — puxa o relatório Shopee DA CONTA (ao-vivo +
// validado) e reconcilia em `comissao` (idempotente por conversionId). Só roda
// com chaves da conta ATIVAS (sem chaves → sem afiliado → sem relatório). A
// LÓGICA de reconciliação é pura/idempotente (@divulga/domain); aqui só a AGENDA
// + a puxada paginada. Janela móvel ≤90d (7d cobre last-click). Best-effort.
// ───────────────────────────────────────────────────────────────────────────
export function iniciarSchedulerComissao(opts: {
  contaId: string;
  intervaloMs: number;
  sinal: AbortSignal;
}): { parar: () => void } {
  const tick = async (): Promise<void> => {
    const cc = await chavesContaDecifradas(opts.contaId);
    if (!cc || cc.estado !== "ativa") return; // sem chaves ativas → sem relatório.

    const shopee = criarShopeeDoEnv({ chavesConta: cc.chaves, estadoChavesConta: "ativa" });
    if (!shopee.conta) return; // fachada só-central (defensivo).

    const ate = new Date();
    const desde = new Date(ate.getTime() - 7 * 86_400_000); // janela móvel 7d (≤90d).

    // subId1 → campanha_id interno (mapa inverso append-only). A reconciliação
    // resolve o grupo (subId2) via subid_mapa por dentro.
    const resolverCampanha = async (subId1: string): Promise<string> =>
      (await lerSubidCampanhaMapa(opts.contaId, subId1)) ?? subId1;

    // Puxa ao-vivo e validado. O validado avança o estado ao_vivo→validada e
    // alimenta o balde "fora da plataforma" (total validado vs. atribuído).
    // NB: o validatedReport NÃO tem janela de tempo — ele VARRE TODO o conjunto
    // validado (desde/ate são ignorados nesse modo); a reconciliação é idempotente
    // por conversionId, então re-varrer é seguro.
    for (const modo of ["ao_vivo", "validado"] as const) {
      const conversions = await shopee.conta.puxarRelatorioComissao({ desde, ate, modo });

      // Pré-resolve o mapa subId1→campanha p/ as conversions desta puxada (o
      // resolver da reconciliação é SÍNCRONO; pré-carrega assíncrono aqui).
      const mapa = new Map<string, string>();
      for (const c of conversions) {
        const sub1 = c.utmContent.split("-")[0]?.trim();
        if (sub1 && !mapa.has(sub1)) mapa.set(sub1, await resolverCampanha(sub1));
      }

      await reconciliarComissao(
        opts.contaId,
        { desde, ate, conversions },
        {
          campanhaIdResolver: (subId1) => mapa.get(subId1) ?? subId1,
          onAnomalia: (i) =>
            console.warn(`[${APP_NAME}] comissão anomalia atribuição`, i),
        },
      );

      // Balde fora-da-plataforma: total do validatedReport vs. atribuído.
      if (modo === "validado") {
        const totalValidado = conversions.reduce(
          (acc, c) => acc + (c.receitaValidada ?? 0),
          0,
        );
        await registrarComissaoForaPlataforma(
          opts.contaId,
          { desde, ate },
          totalValidado,
        );
      }
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] scheduler-comissao`, e);
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// HEALTH-CHECK SHOPEE (C8) — sonda periódica das chaves da conta. Espelha o
// health-check do router config: decifra na borda + sonda assinada + atualiza o
// estado (ativa→invalida/sem_acesso quando perde acesso EM OPERAÇÃO → notifica),
// e invalida o cache do ShopeeClient da conta. Best-effort; transitório (null)
// não rebaixa. (integracao-shopee §Ciclo de vida "ao conectar E periodicamente".)
// ───────────────────────────────────────────────────────────────────────────
export function iniciarHealthCheckShopee(opts: {
  contaId: string;
  intervaloMs: number;
  sinal: AbortSignal;
}): { parar: () => void } {
  const notif = criarNotifPort(opts.contaId);

  const tick = async (): Promise<void> => {
    const chaves = await prisma.chaveShopeeConta.findMany({
      where: { contaId: opts.contaId },
    });
    for (const chave of chaves) {
      // Sonda só faz sentido p/ chaves que podem virar ativas (ativa/sem_acesso).
      if (chave.estado === "revogada") continue;

      let appSecret: string;
      try {
        const blob = JSON.parse(chave.appSecretRef) as EncryptedBlob;
        appSecret = decrypt(blob, keyProviderFromEnv()).toString("utf8");
      } catch (e) {
        console.error(`[${APP_NAME}] health-check decrypt ${chave.id}`, e);
        continue;
      }

      const estadoReal = await sondarChavesConta(
        { appId: chave.appId, appSecret },
        transporteFetch(),
      );
      const novoEstado = estadoReal ?? chave.estado; // transitório → mantém.
      if (novoEstado === chave.estado) {
        // só carimba a verificação (sem mudança de estado).
        await withConta(
          opts.contaId,
          (tx) =>
            tx.chaveShopeeConta.update({
              where: { id: chave.id },
              data: { healthCheckEm: new Date() },
            }),
          prisma,
        );
        continue;
      }

      await withConta(
        opts.contaId,
        (tx) =>
          tx.chaveShopeeConta.update({
            where: { id: chave.id },
            data: { estado: novoEstado, healthCheckEm: new Date() },
          }),
        prisma,
      );
      invalidarShopeeConta(opts.contaId);

      // ativa → não-ativa EM OPERAÇÃO → pausa + notifica.
      if (chave.estado === "ativa" && novoEstado !== "ativa") {
        await notif.emitir({ tipo: "chaves_shopee_falharam", entidadeRef: opts.contaId });
      }
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] health-check-shopee`, e);
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: () => {} }; // o AbortSignal raiz encerra o while.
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
function isLeitorGrupo(t: Transport): t is Transport & LeitorGrupoTransport {
  return (
    typeof (t as Partial<LeitorGrupoTransport>).lerCodigoConvite === "function" &&
    typeof (t as Partial<LeitorGrupoTransport>).lerMetadataGrupo === "function"
  );
}

/**
 * Resolve um leitor de grupo VIVO a partir de um chip ADMIN do grupo. Tenta os
 * chips marcados `is_admin` primeiro; na ausência (bootstrap), cai p/ os que
 * `participa` e descobre o admin pela própria leitura (souAdmin) — gravando o
 * flag p/ os próximos ticks. Devolve null se nenhum chip vivo for admin.
 */
async function resolverLeitorAdmin(
  contaId: string,
  grupoId: string,
  jid: string,
  registry: RegistryChips,
): Promise<(Transport & LeitorGrupoTransport) | null> {
  // 1ª escolha: chips já conhecidos como admin (rápido, sem leitura extra).
  const admins = await prisma.chipGrupo.findMany({
    where: { grupoId, isAdmin: true, podeEnviar: true },
    select: { chipId: true },
  });
  for (const { chipId } of admins) {
    const t = registry.transporteDe(chipId);
    if (t && isLeitorGrupo(t)) return t;
  }

  // Bootstrap: ninguém marcado admin (ou os marcados estão mortos). Sonda os chips
  // que participam, testando souAdmin via groupMetadata; grava o flag ao achar.
  const candidatos = await prisma.chipGrupo.findMany({
    where: { grupoId, participa: true, podeEnviar: true },
    select: { chipId: true },
  });
  for (const { chipId } of candidatos) {
    const t = registry.transporteDe(chipId);
    if (!t || !isLeitorGrupo(t)) continue;
    try {
      const md = await t.lerMetadataGrupo(jid as Jid);
      // Persiste o que a leitura revelou (admin/não-admin) p/ os próximos ticks.
      await withConta(
        contaId,
        (tx) =>
          tx.chipGrupo.update({
            where: { chipId_grupoId: { chipId, grupoId } },
            data: { isAdmin: md.souAdmin },
          }),
        prisma,
      );
      if (md.souAdmin) return t;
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
function criarLeitorConvite(
  contaId: string,
  registry: RegistryChips,
): LeitorConviteTransporte {
  const jidDoGrupo = (grupoId: string): Promise<string> =>
    prisma.grupo
      .findUniqueOrThrow({ where: { id: grupoId }, select: { jid: true } })
      .then((g) => g.jid);
  return {
    async lerInviteCode(grupoId) {
      const jid = await jidDoGrupo(grupoId);
      const leitor = await resolverLeitorAdmin(contaId, grupoId, jid, registry);
      if (!leitor) throw new Error("sem chip admin vivo");
      const md = await leitor.lerMetadataGrupo(jid as Jid);
      if (!md.souAdmin) throw new Error("chip não-admin");
      return leitor.lerCodigoConvite(jid as Jid);
    },
    async lerContagemMembros(grupoId) {
      const jid = await jidDoGrupo(grupoId);
      const leitor = await resolverLeitorAdmin(contaId, grupoId, jid, registry);
      if (!leitor) throw new Error("sem chip admin vivo");
      return (await leitor.lerMetadataGrupo(jid as Jid)).membros;
    },
  };
}

export function iniciarSchedulerInviteCache(opts: {
  contaId: string;
  intervaloMs: number;
  /** TTL do invite code (revalida code). Default 24h. */
  inviteTtlMs?: number;
  /** TTL da contagem de membros (revalida espaço). Default 5min. */
  membrosTtlMs?: number;
  sinal: AbortSignal;
  registryChips: RegistryChips;
}): { parar: () => void } {
  const inviteTtlMs = opts.inviteTtlMs ?? 24 * 60 * 60 * 1000;
  const membrosTtlMs = opts.membrosTtlMs ?? 5 * 60 * 1000;
  const notif = criarNotifPort(opts.contaId);
  // Um Roteador p/ reusar reconciliarEspaco (idempotente) sobre os links do grupo.
  const leitor = criarLeitorConvite(opts.contaId, opts.registryChips);
  const roteador = new Roteador({ db: prisma, transporte: leitor, inviteTtlMs, membrosTtlMs });

  const tick = async (): Promise<void> => {
    const agora = Date.now();
    // Universo: só os grupos que ALGUM convite_link referencia (os únicos que o
    // roteador roteia), ativos e ainda membros. Os demais não custam leitura.
    const grupos = await prisma.grupo.findMany({
      where: {
        contaId: opts.contaId,
        estado: "ativo",
        membership: { notIn: ["saiu", "inelegivel"] },
        conviteLinkGrupos: { some: {} },
      },
      select: {
        id: true,
        jid: true,
        membrosCountLidoEm: true,
        inviteCache: { select: { lidoEm: true, valido: true } },
      },
    });

    for (const g of grupos) {
      if (opts.sinal.aborted) return;
      // Debounce por TTL: cache de invite válido e fresco E contagem fresca → pula.
      const inviteFresco =
        g.inviteCache?.valido === true &&
        g.inviteCache.lidoEm.getTime() >= agora - inviteTtlMs;
      const membrosFresco =
        g.membrosCountLidoEm != null &&
        g.membrosCountLidoEm.getTime() >= agora - membrosTtlMs;
      if (inviteFresco && membrosFresco) continue;

      try {
        const adm = await resolverLeitorAdmin(opts.contaId, g.id, g.jid, opts.registryChips);
        if (!adm) {
          // Sem chip admin vivo → tombstone (inelegível até reaparecer) + notif.
          await withConta(
            opts.contaId,
            (tx) =>
              tx.grupoInviteCache.upsert({
                where: { grupoId: g.id },
                update: { valido: false },
                create: { grupoId: g.id, inviteCode: "", lidoEm: new Date(), valido: false },
              }),
            prisma,
          );
          await notif.emitir({ tipo: "grupo_sem_chip_admin", entidadeRef: g.id });
          continue;
        }

        const md = await adm.lerMetadataGrupo(g.jid as Jid);
        if (!md.souAdmin) {
          // O resolvedor já tenta admins; cair aqui = corrida (perdeu admin). Pula.
          continue;
        }
        const code = await adm.lerCodigoConvite(g.jid as Jid);

        const ts = new Date();
        await withConta(
          opts.contaId,
          async (tx) => {
            await tx.grupoInviteCache.upsert({
              where: { grupoId: g.id },
              update: { inviteCode: code, lidoEm: ts, valido: true },
              create: { grupoId: g.id, inviteCode: code, lidoEm: ts, valido: true },
            });
            await tx.grupo.update({
              where: { id: g.id },
              data: { membrosCount: md.membros, membrosCountLidoEm: ts },
            });
          },
          prisma,
        );

        // Reconcilia o espaço estimado de cada link que serve este grupo (a partir
        // do snapshot fresco de membros). Idempotente; fora do caminho do clique.
        const links = await prisma.conviteLinkGrupo.findMany({
          where: { grupoId: g.id },
          select: { conviteLinkId: true },
        });
        for (const { conviteLinkId } of links) {
          await roteador.reconciliarEspaco(opts.contaId, conviteLinkId);
        }
      } catch (e) {
        // Um grupo quebrado não trava o tick.
        console.error(`[${APP_NAME}] invite-cache grupo ${g.id}`, e);
      }
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] scheduler-invite-cache`, e);
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// RAMPA DE AQUECIMENTO (C5/A7) — avança a curva (~7 dias aquecendo→aquecido),
// recomputa `limiteEfetivoHoje`, persiste no saldo do dia e reconfigura a
// cadência do chip vivo. A curva é PURA (curvaAquecimento/diasDecorridos em
// @divulga/domain); aqui só a AGENDA + persistência. A curva avança no máx. 1×/dia
// → tick barato (~60s). Best-effort; chip sem rampa ligada é ignorado.
// ───────────────────────────────────────────────────────────────────────────
export function iniciarRampaAquecimento(opts: {
  contaId: string;
  fusoConta: string;
  intervaloMs: number;
  sinal: AbortSignal;
  registryChips: RegistryChips;
}): { parar: () => void } {
  const tick = async (): Promise<void> => {
    const agora = new Date();
    const dia = diaNoFuso(agora, opts.fusoConta);
    const janela = (await prisma.conta.findUnique({ where: { id: opts.contaId } }))
      ?.janelaAtivaChips as { hora_ini: number; hora_fim: number } | undefined;
    const janelaHoras = janelaHorasDaConta(janela);

    const chips = await prisma.chip.findMany({
      where: { contaId: opts.contaId, estado: "ativo", aquecimentoLigado: true },
    });
    for (const chip of chips) {
      if (!chip.rampaInicio) continue; // rampa ligada mas sem início → ignora.
      const dias = diasDecorridos(chip.rampaInicio, agora, opts.fusoConta);
      const aquecido = dias >= 7;
      const limiteNovo = aquecido
        ? chip.limiteDiario
        : curvaAquecimento(dias, chip.limiteDiario);

      // Só persiste/recomputa quando o limite efetivo muda (idempotente).
      if (limiteNovo === chip.limiteEfetivoHoje && (!aquecido || chip.estadoRampa === "aquecido")) {
        continue;
      }
      await withConta(
        opts.contaId,
        (tx) =>
          tx.chip.update({
            where: { id: chip.id },
            data: {
              limiteEfetivoHoje: limiteNovo,
              estadoRampa: aquecido ? "aquecido" : "aquecendo",
            },
          }),
        prisma,
      );
      // Reflete no saldo do dia (preserva consumido — só atualiza limite_efetivo).
      await garantirSaldoDia({ db: prisma }, opts.contaId, chip.id as ChipId, dia, limiteNovo);
      // A7 — recomputa a cadência do chip vivo (o piso depende do limite do dia).
      opts.registryChips
        .handle(chip.id)
        ?.reconfigurarCadencia(cadenciaConfigDeChip(chip, janelaHoras, limiteNovo));
    }
  };

  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] rampa`, e);
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: () => {} }; // o AbortSignal raiz encerra o while.
}

// ───────────────────────────────────────────────────────────────────────────
// RESET DIÁRIO (C6/A7) — detecta a virada do dia no FUSO da conta; cria a linha
// de saldo do novo dia (consumido:0), e recomputa a cadência. A LÓGICA
// (garantirSaldoDia/diaNoFuso) já existe; aqui só a AGENDA + a detecção de virada
// (estado em memória `ultimoDia`). O loop do runner reavalia saldo a cada tick,
// então basta a linha existir p/ "acordar consumo". Granularidade de minuto basta.
// ───────────────────────────────────────────────────────────────────────────
export function iniciarResetDiario(opts: {
  contaId: string;
  fusoConta: string;
  intervaloMs: number;
  sinal: AbortSignal;
  registryChips: RegistryChips;
}): { parar: () => void } {
  let ultimoDia = diaNoFuso(new Date(), opts.fusoConta).toISOString().slice(0, 10);

  const tick = async (): Promise<void> => {
    const dia = diaNoFuso(new Date(), opts.fusoConta);
    const diaStr = dia.toISOString().slice(0, 10);
    if (diaStr === ultimoDia) return; // mesmo dia → no-op.

    const janela = (await prisma.conta.findUnique({ where: { id: opts.contaId } }))
      ?.janelaAtivaChips as { hora_ini: number; hora_fim: number } | undefined;
    const janelaHoras = janelaHorasDaConta(janela);

    const chips = await prisma.chip.findMany({
      where: { contaId: opts.contaId, estado: "ativo" },
    });
    for (const chip of chips) {
      // Usa o limiteEfetivoHoje corrente (já reflete o passo de rampa do dia).
      const limite = chip.limiteEfetivoHoje;
      await garantirSaldoDia({ db: prisma }, opts.contaId, chip.id as ChipId, dia, limite);
      // A7 — recomputa a cadência do chip vivo p/ o limite do novo dia.
      opts.registryChips
        .handle(chip.id)
        ?.reconfigurarCadencia(cadenciaConfigDeChip(chip, janelaHoras, limite));
    }
    ultimoDia = diaStr;
  };

  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] reset-diario`, e);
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
  // (a) publica o terminal por-grupo no SSE (a web agrega N/M ao vivo).
  pub.disparoTerminal(f.batch_id as string, pedido.grupoId, f.estado);
  // (b) A4 — AGREGA e FECHA o lote: recomputa o `disparo.statusAgregado` a partir
  //     dos pedidos do batch e fixa ✅/⚠️/❌ quando TODOS terminam (irmão da
  //     campanha). Sem isto o disparo ficava `enviando` p/ sempre. Idempotente.
  await contabilizarTerminalDisparo(
    { db: prisma },
    { contaId: f.conta_id as string, disparoId: f.batch_id as string },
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
}): { parar: () => Promise<void>; registry: RegistryChips } {
  const ativos = new Map<string, RunnerHandle>();

  // Registry exposto p/ os schedulers (rampa/reset → recompute cadência; reverter
  // → revoke pelo número que despachou). Lê o Map vivo por closure.
  const registry: RegistryChips = {
    handle: (chipId) => ativos.get(chipId),
    transporteDe: (chipId) => ativos.get(chipId)?.transport ?? null,
    todos: () => [...ativos.entries()].map(([chipId, handle]) => ({ chipId, handle })),
  };

  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      let querSet: Set<string> | undefined;
      try {
        const querem = await prisma.chip.findMany({
          where: {
            contaId: opts.contaId,
            OR: [{ estado: "ativo" }, { estadoSessao: "qr_pendente" }],
          },
          select: { id: true, estadoSessao: true },
        });
        querSet = new Set(querem.map((c) => c.id));

        // SOBE os que faltam. Cada boot em seu PRÓPRIO try/catch: um chip
        // quebrado (auth corrompido etc.) NÃO bloqueia o boot dos demais nem a
        // fase DESCE deste tick.
        for (const c of querem) {
          const existente = ativos.get(c.id);
          if (existente) {
            // Runner VIVO mas em estado TERMINAL (deslogado/estacionado) = ZUMBI:
            // não recupera sozinho. Só o derruba p/ recriar fresco (que emite QR
            // novo) QUANDO o usuário pediu re-pareamento (DB=qr_pendente, via
            // botão Connect). Senão (deslogado parado, sem pedido) deixa quieto —
            // "não auto-resolve". Sem isto, logout→Connect nunca mostra QR: o
            // zumbi fica no mapa e o `continue` bloqueia o re-boot.
            const st = existente.sessao.estadoAtual();
            const zumbiPedindoQr =
              (st === "deslogado" || st === "estacionado") &&
              c.estadoSessao === "qr_pendente";
            if (!zumbiPedindoQr) continue;
            ativos.delete(c.id);
            await existente.parar();
          }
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
                // C12 — reverter resolve o transporte do número que despachou
                // pelo registry vivo (pode não ser o chip que recebeu o ack).
                transportePorChip: (chipId) => registry.transporteDe(chipId),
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
    registry,
    parar: async () => {
      const handles = [...ativos.values()];
      ativos.clear();
      await Promise.all(handles.map((h) => h.parar()));
    },
  };
}

// SCHEDULER DE GC — janela rolante de 30 dias dos eventos de métrica (LGPD +
// escala). DELETE simples (volume modesto; partição só se a escala exigir). NÃO
// toca grupo_membro (é estado atual, não série temporal). Conta-escopado.
const RETENCAO_MS = 30 * 24 * 60 * 60 * 1000;
export function iniciarSchedulerGc(opts: {
  contaId: string;
  intervaloMs: number;
  sinal: AbortSignal;
}): { parar: () => void } {
  const tick = async (): Promise<void> => {
    const corte = new Date(Date.now() - RETENCAO_MS);
    await withConta(
      opts.contaId,
      async (tx) => {
        await tx.cliqueEvento.deleteMany({
          where: { contaId: opts.contaId, ts: { lt: corte } },
        });
        await tx.conviteCliqueEvento.deleteMany({
          where: { contaId: opts.contaId, ts: { lt: corte } },
        });
        await tx.reciboLeitura.deleteMany({
          where: { contaId: opts.contaId, criadoEm: { lt: corte } },
        });
        await tx.membroEvento.deleteMany({
          where: { contaId: opts.contaId, ts: { lt: corte } },
        });
      },
      prisma,
    );
  };
  const loop = async (): Promise<void> => {
    while (!opts.sinal.aborted) {
      try {
        await tick();
      } catch (e) {
        console.error(`[${APP_NAME}] scheduler-gc`, e);
      }
      await sleep(opts.intervaloMs, opts.sinal);
    }
  };
  void loop();
  return { parar: () => {} };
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

  // SUPERVISOR primeiro: os schedulers (rampa/reset) e o adaptador de reação (A6)
  // dependem do seu `registry` p/ alcançar um chip vivo. O loop interno só começa
  // a subir chips de forma assíncrona, então criá-lo aqui é seguro.
  const sup = iniciarSupervisorChips({
    contaId,
    fusoConta,
    keys,
    intervaloMs: 2_500,
    sinal,
    publicador,
    fila,
  });

  // C11/C12 — PUBLICA os handles vivos (Fila real + registry de chips) p/ a borda
  // da api alcançar no all-in-one (reverter: cancelar pendentes + revoke enviados).
  publicarRuntimeControles(contaId, fila, sup.registry);

  // A6 — adaptador de REAÇÃO compartilhado: linkStatusId → (messageId,key,jid de
  // entrada) → react ✅/⚠️/❌ pelo transporte de QUALQUER chip vivo no grupo de
  // entrada (todos veem o mesmo grupo). Best-effort: nunca propaga throw.
  const aplicarReacao = (linkStatusId: string, reacao: ReacaoFinal): void => {
    void aplicarReacaoFinal(contaId, sup.registry, linkStatusId, reacao).catch((e) =>
      console.error(`[${APP_NAME}] aplicar-reacao ${linkStatusId}`, e),
    );
  };

  // 1. RELAY — pedidos já gravados pela api fluem p/ a fila.
  const pararRelay = iniciarRelayOutbox({ contaId, intervaloMs: 1_000, sinal, fila });

  // 2. FEEDBACK DISPARO — registra onTerminal ANTES de qualquer envio.
  const pararFeedback = iniciarFeedbackDisparo({ contaId, publicador, fila });

  // 2b. FEEDBACK CAMPANHA — MESMA Fila/onTerminal, filtra origem=campanha: fecha
  //     reserva_cooldown (definitiva|liberada) + agrega o campanha_link_status
  //     (✅ só quando TODOS entregam, ⚠️ parcial, ❌ nenhum) e aplica a reação
  //     final no grupo de entrada (A6).
  const pararFeedbackCampanha = iniciarFeedbackCampanha({ contaId, fila, aplicarReacao });

  // 3. REAPER — recupera leases órfãos / fecha incertos + varre cobertura
  //    (aguardando_cobertura → grupo_descoberto; A5 JÁ ligado dentro de reaper.tick).
  const reaper = iniciarReaper({ contaId, fusoConta, intervaloMs: 5_000, sinal, fila });

  // 4. GATING (C3) — promove aguardando_janela → elegivel (latência baixa).
  const pararGating = iniciarGating({ contaId, fila, intervaloMs: 1_000, sinal });

  // 5. RAMPA (C5/A7) — avança a curva de aquecimento + recomputa limite/cadência.
  const pararRampa = iniciarRampaAquecimento({
    contaId,
    fusoConta,
    intervaloMs: 60_000,
    sinal,
    registryChips: sup.registry,
  });

  // 6. RESET DIÁRIO (C6/A7) — cria a linha de saldo na virada do dia + cadência.
  const pararReset = iniciarResetDiario({
    contaId,
    fusoConta,
    intervaloMs: 60_000,
    sinal,
    registryChips: sup.registry,
  });

  // 7. HEALTH-CHECK SHOPEE (C8) — sonda periódica das chaves da conta (~6h).
  const pararHealthShopee = iniciarHealthCheckShopee({
    contaId,
    intervaloMs: 6 * 60 * 60 * 1000,
    sinal,
  });

  // 8. SCHEDULER DE COMISSÃO (C9) — puxa relatório + reconcilia (~30min).
  const pararComissao = iniciarSchedulerComissao({
    contaId,
    intervaloMs: 30 * 60 * 1000,
    sinal,
  });

  // 9. SCHEDULER DO INVITE-CACHE (C14a) — popula grupo_invite_cache + membros via
  //    chip admin vivo e reconcilia o espaço estimado dos links (~5min; debounce
  //    real é por-grupo via TTL). Depende do registry vivo do supervisor.
  const pararInviteCache = iniciarSchedulerInviteCache({
    contaId,
    intervaloMs: 5 * 60 * 1000,
    sinal,
    registryChips: sup.registry,
  });

  // GC — janela rolante de 30d dos eventos de métrica (LGPD + escala). Roda no
  // boot e a cada 6h.
  const pararGc = iniciarSchedulerGc({
    contaId,
    intervaloMs: 6 * 60 * 60 * 1000,
    sinal,
  });

  console.log(`[${APP_NAME}] orquestração iniciada (conta=${contaId}, fuso=${fusoConta})`);

  return {
    fila,
    parar: async () => {
      // ordem inversa do boot.
      limparRuntimeControles(contaId); // C11 — handles vivos saem do registro.
      await sup.parar();
      pararGc.parar();
      pararInviteCache.parar();
      pararComissao.parar();
      pararHealthShopee.parar();
      pararReset.parar();
      pararRampa.parar();
      pararGating.parar();
      reaper.parar();
      pararFeedbackCampanha();
      pararFeedback();
      pararRelay();
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// A6 — aplica a reação FINAL (✅/⚠️/❌) na mensagem do grupo de entrada que
// originou um link-status. Resolve messageId+key+jid de entrada do
// campanha_link_status + conta/fonteConfig; reage pelo transporte de QUALQUER
// chip vivo (todos veem o mesmo grupo de entrada). Best-effort.
// ───────────────────────────────────────────────────────────────────────────
async function aplicarReacaoFinal(
  contaId: string,
  registry: RegistryChips,
  linkStatusId: string,
  reacao: ReacaoFinal,
): Promise<void> {
  const cls = await prisma.campanhaLinkStatus.findUnique({
    where: { id: linkStatusId },
    select: { messageId: true, key: true, campanha: { select: { fonteConfig: true } } },
  });
  if (!cls) return;

  // jid do grupo de entrada: por-campanha (fonteConfig) ?? central (conta).
  const cfg = cls.campanha.fonteConfig as { grupo_entrada_jid?: string } | null;
  let jidEntrada = cfg?.grupo_entrada_jid;
  if (!jidEntrada) {
    const conta = await prisma.conta.findUnique({
      where: { id: contaId },
      select: { grupoEntradaJid: true },
    });
    jidEntrada = conta?.grupoEntradaJid ?? undefined;
  }
  if (!jidEntrada) return; // sem grupo de entrada conhecido → nada a reagir.

  // Qualquer chip vivo serve (todos no mesmo grupo de entrada).
  const vivo = registry.todos()[0];
  if (!vivo) return; // nenhum chip vivo p/ reagir agora.

  await vivo.handle.transport.react(
    jidEntrada as Jid,
    cls.messageId as MessageId,
    EMOJI[reacao],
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
