// INTERFACE Transport — o gateway burro por número (1 chip = 1 número = 1 socket).
//
// Entrega MECANISMOS crus: abrir sessão, enviar, receber, listar grupos,
// recibos — e nada mais. Não conhece produto/campanha/pedido/cooldown; não
// inventa ritmo; não atribui grupo. Expõe HOOKS crus; quem consome cada um é da
// camada de cima. Implementação: BaileysTransport (real). REAL-ONLY — não há
// impl fake/mock. (integracao-zap.md; arquitetura.md §4/§9)
//
// Os nomes/payloads dos hooks vêm de integracao-zap.md §"O que é" e §"Conversa com".

import { z } from "zod";
import { jidSchema, messageIdSchema } from "./ids.js";
import type { Jid, MessageId } from "./ids.js";
import {
  classeDesconexaoSchema,
  sendErroSchema,
  grupoLeituraErroSchema,
} from "./enums.js";
import { postSchema, type Post, type PostPrevia } from "./post.js";

// ═══════════════════════════════════════════════════════════════════════════
// PAYLOADS DOS HOOKS
// ═══════════════════════════════════════════════════════════════════════════

// onQr — QR cru pro front pintar (connection.update → evento `qr`).
export const qrEventoSchema = z.object({ qr: z.string() });
export type QrEvento = z.infer<typeof qrEventoSchema>;

// onOpen(phone) — sessão abriu; telefone do número conectado.
export const openEventoSchema = z.object({ telefone: z.string() });
export type OpenEvento = z.infer<typeof openEventoSchema>;

// onLoggedOut — desconexão TERMINAL (401/403/device_removed): descarta cred,
// alerta o dono, pede QR novo. Não reconecta.
export const loggedOutEventoSchema = z.object({
  // classe sempre "terminal" aqui; carregada p/ rastreio.
  classe: classeDesconexaoSchema,
  status_code: z.number().int().optional(),
  motivo: z.string().optional(),
});
export type LoggedOutEvento = z.infer<typeof loggedOutEventoSchema>;

// onGroups — discovery no `open` (groupFetchAllParticipating). Snapshot de
// membership {jid, subject}[]. Vira a curadoria por chip.
export const grupoDescobertoSchema = z.object({
  jid: jidSchema,
  subject: z.string(),
  /** Nº de participantes no snapshot do discovery (best-effort). */
  membros: z.number().int().nonnegative().optional(),
  /** IDs (lid/jid) dos participantes — base do diff de membros (grupo_membro). */
  participantes: z.array(z.string()).optional(),
});
export type GrupoDescoberto = z.infer<typeof grupoDescobertoSchema>;
export const groupsEventoSchema = z.array(grupoDescobertoSchema);
export type GroupsEvento = z.infer<typeof groupsEventoSchema>;

// onMembrosDelta — group-participants.update (push, zero query). Variação de
// membros (+N entrar / -N sair); promote/demote/modify NÃO mexem no count. NÃO
// traz o total absoluto, só o delta — o absoluto vem do discovery/reconcile.
export const membrosDeltaEventoSchema = z.object({
  jid: jidSchema,
  autor: z.string(),
  participantes: z.array(z.string()),
  delta: z.number().int(),
});
export type MembrosDeltaEvento = z.infer<typeof membrosDeltaEventoSchema>;

// onInbound — msg de grupo já filtrada na borda (notify/append, só @g.us,
// anti-replay 90s, echo-guard via `sent`, dedup nível-1 `seen` por-conexão).
// `key` opaca (p/ aplicar react a jusante). (integracao-zap.md §Ingestão)
export const inboundEventoSchema = z.object({
  group_jid: jidSchema,
  message_id: messageIdSchema,
  text: z.string(),
  // key crua do Baileys (WAMessageKey) — opaca aqui; usada p/ react/revoke.
  key: z.unknown(),
});
export type InboundEvento = z.infer<typeof inboundEventoSchema>;

// onReceipts — recibo por-participante em grupo, CRU (volátil, parcial, só
// positivos). userJid é um LID (pseudônimo estável por pessoa, não o telefone).
// Interpretar (piso de alcance ≥N) e atribuir (pela messageId) é a jusante.
// (integracao-zap.md §Receipts)
export const reciboSchema = z.object({
  message_id: messageIdSchema,
  user_jid: z.string(), // LID
  delivered_at: z.date().optional(),
  read_at: z.date().optional(),
});
export type Recibo = z.infer<typeof reciboSchema>;
export const receiptsEventoSchema = z.array(reciboSchema);
export type ReceiptsEvento = z.infer<typeof receiptsEventoSchema>;

// send(jid, content, messageId) — content é o post renderizado (opaco p/ o
// transporte). messageId vem de FORA (determinístico do id_pedido). Só envia
// com socket `open`; senão erro síncrono distinto (NotConnected), sem ack, sem
// consumir. (integracao-zap.md §Envio)
export const sendContentSchema = postSchema;
// SendContent = o post renderizado + um campo RUNTIME-only `previa.thumbnailJpeg`
// (Buffer/Uint8Array). NÃO entra no schema Zod (não persiste no post nem viaja no
// wire-JSON — o post serializado é JSON puro): a thumb é resolvida pelo worker
// ANTES do envio e anexada na borda; o transporte burro só a repassa como
// `jpegThumbnail` do card. (frente RUNTIME — imagem no preview)
export type SendContent = Omit<Post, "previa"> & {
  previa?: PostPrevia & {
    /**
     * Thumbnail 192px JÁ composta (worker), pronta p/ o `jpegThumbnail` do card.
     * Caminho LEGADO (preview PEQUENO); o caminho principal hoje é o `hero`.
     */
    thumbnailJpeg?: Uint8Array;
    /**
     * HERO do card JÁ composto pelo worker (imagem CHEIA + thumb + dimensões).
     * RUNTIME-only (fora do schema Zod — não persiste no post nem viaja no wire):
     * o transporte FAZ UPLOAD da `imagem` cheia e monta o `highQualityThumbnail`
     * do WAUrlInfo, disparando o HERO GRANDE do WhatsApp. (frente RUNTIME — imagem
     * no preview, replicando o divulgador legado buildHeroLinkPreview)
     */
    hero?: {
      /** Imagem CHEIA (paisagem 1200×630 ou original) — sobe via waUploadToServer. */
      imagem: Uint8Array;
      /** Thumb pequena (192px) — vai no `jpegThumbnail` do WAUrlInfo. */
      thumb: Uint8Array;
      /** Largura da imagem cheia → `imageMessage.width`. */
      largura: number;
      /** Altura da imagem cheia → `imageMessage.height`. */
      altura: number;
    };
  };
};

// Ack cru do servidor ("aceito") devolvido pelo send. Idempotente por messageId
// (reenvio com mesmo messageId devolve ack normalmente; o transporte não
// distingue "deduplicado pelo WhatsApp" de "entregue agora").
export const sendAckSchema = z.object({
  message_id: messageIdSchema,
  aceito_em: z.date(),
});
export type SendAck = z.infer<typeof sendAckSchema>;

// Erro síncrono do send — recusado sem ack, sem consumir.
export const sendErroResultadoSchema = z.object({
  erro: sendErroSchema,
  detalhe: z.string().optional(),
});
export type SendErroResultado = z.infer<typeof sendErroResultadoSchema>;

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG do runner do transporte (jitter recebido de fora — nunca inventado).
// ═══════════════════════════════════════════════════════════════════════════
export const transportConfigSchema = z.object({
  jitter_min_ms: z.number().int().nonnegative(),
  jitter_max_ms: z.number().int().nonnegative(),
});
export type TransportConfig = z.infer<typeof transportConfigSchema>;

// ═══════════════════════════════════════════════════════════════════════════
// A INTERFACE — TS puro (callbacks de registro de hook + ações). Zero I/O aqui;
// as implementações (Baileys/Fake) vivem em packages/transport.
// ═══════════════════════════════════════════════════════════════════════════

/** Função de cancelamento de inscrição de um hook. */
export type Unsubscribe = () => void;

/**
 * Persistência de auth — o transporte só conhece estes dois hooks; cripto
 * (AES-256-GCM, key_id) e banco ficam FORA dele. loadAuth devolve o blob
 * `{creds, keys}` (opaco) ou null para pareamento fresco. (integracao-zap.md §Sessão)
 */
export interface AuthStore {
  loadAuth(): Promise<unknown | null>;
  saveAuth(blob: unknown): Promise<void>;
}

/**
 * Transporte burro por número. Os `on*` registram hooks crus (o transporte não
 * sabe quem consome); as ações (send/react/revoke/connect/logout/destroy)
 * operam o socket. A vida do socket é amarrada a um lease vivo (single-owner),
 * cujo algoritmo é da fila/orquestração — o transporte só o consome.
 */
export interface Transport {
  // ── Hooks de sessão / descoberta ──────────────────────────────────────────
  /** QR cru pro front pintar. */
  onQr(cb: (e: QrEvento) => void): Unsubscribe;
  /** Sessão abriu — telefone do número. */
  onOpen(cb: (e: OpenEvento) => void): Unsubscribe;
  /** Desconexão terminal — descartar cred, pedir QR novo. */
  onLoggedOut(cb: (e: LoggedOutEvento) => void): Unsubscribe;
  /** Discovery de grupos no `open` (snapshot de membership). */
  onGroups(cb: (e: GroupsEvento) => void): Unsubscribe;
  /** group-participants.update (push) — variação de membros +N/-N por grupo. */
  onMembrosDelta(cb: (e: MembrosDeltaEvento) => void): Unsubscribe;

  // ── Hooks de ingestão / métricas ─────────────────────────────────────────
  /** Msg de grupo já filtrada na borda (notify/append, anti-replay, echo-guard). */
  onInbound(cb: (e: InboundEvento) => void): Unsubscribe;
  /** Recibo cru por-participante (piso de alcance; interpretar é a jusante). */
  onReceipts(cb: (e: ReceiptsEvento) => void): Unsubscribe;

  // ── Ações de envio ────────────────────────────────────────────────────────
  /**
   * Envia ao grupo. messageId vem de FORA (determinístico do id_pedido). Só com
   * socket `open`; senão rejeita síncrono com SendErroResultado (sem ack, sem
   * consumir). Reenvio com o mesmo messageId é idempotente no wire.
   */
  send(
    jid: Jid,
    content: SendContent,
    messageId: MessageId
  ): Promise<SendAck>;
  /**
   * Reage a uma mensagem (ingestão: ⌛→✅/⚠️/❌). Best-effort.
   * `chaveOriginal` = a key CRUA da mensagem-alvo (WAMessageKey do inbound, opaca
   * aqui). É o caminho correto: traz `fromMe` + `participant` exatos — sem ela o
   * WhatsApp Web não casa a mensagem-alvo (a msg do próprio dono é `fromMe:true`).
   */
  react(jid: Jid, messageId: MessageId, emoji: string, chaveOriginal?: unknown): Promise<void>;
  /**
   * "Apagar para todos" — best-effort: só o número que enviou, dentro da janela
   * de revoke. Usado por controles (reverter). (integracao-zap.md §Envio)
   */
  revoke(jid: Jid, messageId: MessageId): Promise<void>;

  // ── Ciclo de vida do socket ──────────────────────────────────────────────
  /** Sobe o socket (dispara onQr no pareamento; onOpen ao escanear). */
  connect(): Promise<void>;
  /** Desloga (descarta cred cifrada). */
  logout(): Promise<void>;
  /** Para o runner / fecha o socket (perda de lease → stop imediato). */
  destroy(): Promise<void>;
}

// ═══════════════════════════════════════════════════════════════════════════
// LEITURAS DE GRUPO p/ o ROTEADOR DE CONVITE (port IRMÃO do Transport).
//
// Separado da interface Transport (que é o gateway de ENVIO burro/coeso): só o
// roteador-de-convite consome estas leituras, e só via um chip ADMIN do grupo. A
// MESMA impl (BaileysTransport) cumpre ambos — o registry de chips devolve o
// mesmo objeto, estreitado por type-guard. (roteador-de-convite.md §Conversa com)
// ═══════════════════════════════════════════════════════════════════════════

/** Erro síncrono de leitura de grupo — recusa, sem efeito. */
export const grupoLeituraErroResultadoSchema = z.object({
  erro: grupoLeituraErroSchema,
  detalhe: z.string().optional(),
});
export type GrupoLeituraErroResultado = z.infer<
  typeof grupoLeituraErroResultadoSchema
>;

/** Metadata de grupo lida via chip ADMIN (groupMetadata). */
export const grupoMetadataSchema = z.object({
  jid: jidSchema,
  /** Contagem de membros atual (participants.length). */
  membros: z.number().int().nonnegative(),
  /** true se ESTE número é admin/superadmin no grupo. */
  souAdmin: z.boolean(),
  /** announce:true = só admin posta (revalidação pré-send / Direção). */
  somenteAdmin: z.boolean(),
});
// `jid` no tipo público é o `Jid` (Brand manual de ids.ts) — o mesmo que `send`/
// `lerCodigoConvite` recebem — em vez do brand do Zod (z.infer), p/ casar sem cast.
export interface GrupoMetadata {
  jid: Jid;
  membros: number;
  souAdmin: boolean;
  somenteAdmin: boolean;
}

/**
 * Leituras de grupo p/ o roteador de convite. Só o chip ADMIN do grupo obtém
 * invite code; chip não-admin REJEITA (NotAdmin) — o roteador trata como
 * inelegível. Port irmão do Transport (a mesma impl Baileys o cumpre).
 */
export interface LeitorGrupoTransport {
  /** sock.groupInviteCode(jid). Rejeita NotConnected/NotAdmin/SemCodigo. */
  lerCodigoConvite(jid: Jid): Promise<string>;
  /** sock.groupMetadata(jid) → contagem + flags. Rejeita NotConnected. */
  lerMetadataGrupo(jid: Jid): Promise<GrupoMetadata>;
  /**
   * sock.groupFetchAllParticipating() → snapshot COMPLETO dos grupos onde o chip
   * participa (1 chamada, com size). Usado pelo botão "Atualizar" e pelo reconcile:
   * a ausência de um grupo no retorno = o chip saiu dele (set-difference/reaper).
   */
  lerGruposParticipando(): Promise<GroupsEvento>;
}
