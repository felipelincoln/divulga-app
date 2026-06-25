// @divulga/api — SSE (Server-Sent Events) sobre Fastify.
//
// 03-api §Realtime: SSE como default (todos os fluxos ao vivo são server→client
// unidirecionais). Um endpoint por preocupação:
//   /stream/chips/:id/session   → QR cru + open + logged_out + estacionado
//   /stream/chips               → saldo ao vivo + status de sessão de todos
//   /stream/disparos/:id        → status de envio ao vivo por grupo (N/M)
//   /stream/notificacoes        → push de avisos in-app  (JÁ FUNCIONAL via hub)
//
// O canal de NOTIFICAÇÕES é ligado AGORA ao `hub.onNotificacao` do domínio
// (módulo de notificações já pronto). Os demais canais ficam funcionais (handshake
// SSE + heartbeat + barramento interno `SseBus`) mas suas FONTES de evento de
// runtime (onQr do transporte, débito de saldo da orquestração, feedback terminal
// da fila) ainda não existem em processo: marcadas // WIRE-RUNTIME. Quando a
// orquestração/transporte publicarem nesses tópicos via `bus.publicar(...)`, os
// clientes já conectados recebem sem mudar a borda.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { onNotification } from "@divulga/domain";
import type { NotificationEvent } from "@divulga/domain";

// ─────────────────────────────────────────────────────────────────────────────
// Barramento interno: tópico string → conjunto de conexões SSE abertas.
// Fontes de runtime publicam aqui; cada conexão é um assinante de UM tópico.
// ─────────────────────────────────────────────────────────────────────────────

interface SseConnection {
  topic: string;
  send: (event: string, data: unknown) => void;
}

export class SseBus {
  private readonly connections = new Map<string, Set<SseConnection>>();
  // Último evento por tópico, p/ REPLAY ao novo assinante: quem abre o dialog
  // DEPOIS do evento (ex.: o QR atual, o estado de sessão) já vê o estado
  // corrente sem esperar a próxima emissão. Como o cache guarda o ÚLTIMO evento,
  // após o chip parear (`open`) ele substitui o `qr` — nunca replica QR velho.
  // (// WIRE-PROD: no split com Redis, o último-valor vem de um cache compartilhado.)
  private readonly last = new Map<string, { event: string; data: unknown }>();

  subscribe(c: SseConnection): () => void {
    let set = this.connections.get(c.topic);
    if (!set) {
      set = new Set();
      this.connections.set(c.topic, set);
    }
    set.add(c);
    // Replay do último evento conhecido do tópico ao recém-chegado.
    const last = this.last.get(c.topic);
    if (last) {
      try {
        c.send(last.event, last.data);
      } catch {
        // conexão quebrada não derruba a assinatura.
      }
    }
    return () => {
      const s = this.connections.get(c.topic);
      s?.delete(c);
      if (s && s.size === 0) this.connections.delete(c.topic);
    };
  }

  /** Publica um evento a todos os assinantes de um tópico (WIRE-RUNTIME chama isto). */
  publish(topic: string, event: string, data: unknown): void {
    this.last.set(topic, { event, data }); // cache p/ replay no próximo assinante
    const set = this.connections.get(topic);
    if (!set) return;
    for (const c of set) {
      try {
        c.send(event, data);
      } catch {
        // conexão quebrada não derruba as demais.
      }
    }
  }

  /** Nº de assinantes de um tópico (observabilidade/teste). */
  count(topic: string): number {
    return this.connections.get(topic)?.size ?? 0;
  }
}

/** Barramento default do processo. */
export const sseBus = new SseBus();

// Tópicos canônicos (uma função por preocupação evita strings soltas).
export const Topics = {
  chipSession: (chipId: string) => `chip:${chipId}:session`,
  chipsAll: () => `chips:all`,
  blast: (blastId: string) => `disparo:${blastId}`,
  notifications: () => `notificacoes`,
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Helper: prepara a `reply` Fastify p/ SSE e devolve um `enviar` + heartbeat.
// ─────────────────────────────────────────────────────────────────────────────

interface SseChannel {
  send: (event: string, data: unknown) => void;
  close: () => void;
}

function openSseChannel(req: FastifyRequest, reply: FastifyReply): SseChannel {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // desliga buffering de proxies (nginx).
  });
  // comentário inicial força o flush do header em alguns proxies.
  reply.raw.write(":ok\n\n");

  const send = (event: string, data: unknown): void => {
    reply.raw.write(`event: ${event}\n`);
    reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Heartbeat: comentário a cada 25s segura a conexão viva (proxies/timeouts).
  const heartbeat = setInterval(() => {
    try {
      reply.raw.write(`:hb\n\n`);
    } catch {
      /* ignore */
    }
  }, 25_000);
  // Não segura o event loop só por causa do heartbeat.
  heartbeat.unref?.();

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    try {
      reply.raw.end();
    } catch {
      /* ignore */
    }
  };

  req.raw.on("close", close);
  return { send, close };
}

// ─────────────────────────────────────────────────────────────────────────────
// Registro das rotas SSE no Fastify.
// ─────────────────────────────────────────────────────────────────────────────

export interface RegisterSseOpts {
  bus?: SseBus;
}

export function registerSse(app: FastifyInstance, opts: RegisterSseOpts = {}): void {
  const bus = opts.bus ?? sseBus;

  // ── /stream/notificacoes — JÁ FUNCIONAL (hub do domínio) ──────────────────
  app.get("/stream/notificacoes", (req, reply) => {
    const channel = openSseChannel(req, reply);
    // Liga DIRETO ao hub de notificações do domínio: toda emissão (criada /
    // coalescida / resolvida / lida) chega aqui em tempo real.
    const off = onNotification((e: NotificationEvent) => {
      channel.send(e.kind, e);
    });
    req.raw.on("close", off);
  });

  // ── /stream/chips/:id/session — QR cru + open + logged_out + estacionado ──
  // WIRE-RUNTIME: a FONTE (onQr/onOpen/onLoggedOut do Transport do chip) é
  // publicada pela camada de transporte/sessão via bus.publicar(
  //   Topicos.chipSession(id), "qr"|"open"|"logged_out"|"estacionado", payload).
  // O canal já entrega ao cliente assim que algo for publicado.
  app.get<{ Params: { id: string } }>("/stream/chips/:id/session", (req, reply) => {
    const channel = openSseChannel(req, reply);
    const off = bus.subscribe({
      topic: Topics.chipSession(req.params.id),
      send: channel.send,
    });
    req.raw.on("close", off);
  });

  // ── /stream/chips — saldo ao vivo + status de sessão de TODOS os chips ────
  // WIRE-RUNTIME: a orquestração publica débito de saldo / mudança de sessão em
  // Topicos.chipsTodos() ("saldo" | "sessao").
  app.get("/stream/chips", (req, reply) => {
    const channel = openSseChannel(req, reply);
    const off = bus.subscribe({
      topic: Topics.chipsAll(),
      send: channel.send,
    });
    req.raw.on("close", off);
  });

  // ── /stream/disparos/:id — status de envio ao vivo por grupo (N/M) ────────
  // WIRE-RUNTIME: o feedback terminal da fila publica em Topicos.disparo(id)
  // ("grupo" {grupo_id,status} | "progresso" {n,m} | "fim").
  app.get<{ Params: { id: string } }>("/stream/disparos/:id", (req, reply) => {
    const channel = openSseChannel(req, reply);
    const off = bus.subscribe({
      topic: Topics.blast(req.params.id),
      send: channel.send,
    });
    req.raw.on("close", off);
  });
}
