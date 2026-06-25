// @divulga/api — SSE (Server-Sent Events) over Fastify.
//
// 03-api §Realtime: SSE as the default (every live flow is unidirectional
// server→client). One endpoint per concern:
//   /stream/chips/:id/session   → raw QR + open + logged_out + parked
//   /stream/chips               → live balance + session status of all chips
//   /stream/disparos/:id        → live send status per group (N/M)
//   /stream/notificacoes        → in-app notification push  (ALREADY LIVE via hub)
//
// The NOTIFICATIONS channel is wired NOW to the domain's `hub.onNotificacao`
// (the notifications module is already done). The other channels are functional
// (SSE handshake + heartbeat + internal `SseBus` bus) but their runtime event
// SOURCES (transport's onQr, orchestration's balance debit, the queue's terminal
// feedback) do not yet exist in-process: marked // WIRE-RUNTIME. Once
// orchestration/transport publish to those topics via `bus.publicar(...)`, the
// already-connected clients receive them without changing the edge.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { onNotification } from "@divulga/domain";
import type { NotificationEvent } from "@divulga/domain";

// ─────────────────────────────────────────────────────────────────────────────
// Internal bus: string topic → set of open SSE connections.
// Runtime sources publish here; each connection subscribes to ONE topic.
// ─────────────────────────────────────────────────────────────────────────────

interface SseConnection {
  topic: string;
  send: (event: string, data: unknown) => void;
}

export class SseBus {
  private readonly connections = new Map<string, Set<SseConnection>>();
  // Last event per topic, for REPLAY to a new subscriber: whoever opens the dialog
  // AFTER the event (e.g. the current QR, the session state) already sees the
  // current state without waiting for the next emission. Since the cache keeps the
  // LAST event, once the chip pairs (`open`) it replaces the `qr` — never replays a
  // stale QR.
  // (// WIRE-PROD: in the multi-process split, the last-value comes from a shared cache.)
  private readonly last = new Map<string, { event: string; data: unknown }>();

  subscribe(c: SseConnection): () => void {
    let set = this.connections.get(c.topic);
    if (!set) {
      set = new Set();
      this.connections.set(c.topic, set);
    }
    set.add(c);
    // Replay the topic's last known event to the newcomer.
    const last = this.last.get(c.topic);
    if (last) {
      try {
        c.send(last.event, last.data);
      } catch {
        // a broken connection does not bring down the subscription.
      }
    }
    return () => {
      const s = this.connections.get(c.topic);
      s?.delete(c);
      if (s && s.size === 0) this.connections.delete(c.topic);
    };
  }

  /** Publishes an event to all subscribers of a topic (WIRE-RUNTIME calls this). */
  publish(topic: string, event: string, data: unknown): void {
    this.last.set(topic, { event, data }); // cache for replay to the next subscriber
    const set = this.connections.get(topic);
    if (!set) return;
    for (const c of set) {
      try {
        c.send(event, data);
      } catch {
        // a broken connection does not bring down the others.
      }
    }
  }

  /** Number of subscribers of a topic (observability/test). */
  count(topic: string): number {
    return this.connections.get(topic)?.size ?? 0;
  }
}

/** Default bus of the process. */
export const sseBus = new SseBus();

// Canonical topics (one function per concern avoids stray strings).
export const Topics = {
  chipSession: (chipId: string) => `chip:${chipId}:session`,
  chipsAll: () => `chips:all`,
  blast: (blastId: string) => `disparo:${blastId}`,
  notifications: () => `notificacoes`,
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Helper: prepares the Fastify `reply` for SSE and returns a `send` + heartbeat.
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
    "X-Accel-Buffering": "no", // disables proxy buffering (nginx).
  });
  // an initial comment forces the header flush in some proxies.
  reply.raw.write(":ok\n\n");

  const send = (event: string, data: unknown): void => {
    reply.raw.write(`event: ${event}\n`);
    reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Heartbeat: a comment every 25s keeps the connection alive (proxies/timeouts).
  const heartbeat = setInterval(() => {
    try {
      reply.raw.write(`:hb\n\n`);
    } catch {
      /* ignore */
    }
  }, 25_000);
  // Don't keep the event loop alive just for the heartbeat.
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
// Registration of the SSE routes on Fastify.
// ─────────────────────────────────────────────────────────────────────────────

export interface RegisterSseOpts {
  bus?: SseBus;
}

export function registerSse(app: FastifyInstance, opts: RegisterSseOpts = {}): void {
  const bus = opts.bus ?? sseBus;

  // ── /stream/notificacoes — ALREADY LIVE (domain hub) ──────────────────────
  app.get("/stream/notificacoes", (req, reply) => {
    const channel = openSseChannel(req, reply);
    // Wires DIRECTLY to the domain's notifications hub: every emission (created /
    // coalesced / resolved / read) arrives here in real time.
    const off = onNotification((e: NotificationEvent) => {
      channel.send(e.kind, e);
    });
    req.raw.on("close", off);
  });

  // ── /stream/chips/:id/session — raw QR + open + logged_out + parked ───────
  // WIRE-RUNTIME: the SOURCE (the chip Transport's onQr/onOpen/onLoggedOut) is
  // published by the transport/session layer via bus.publicar(
  //   Topicos.chipSession(id), "qr"|"open"|"logged_out"|"estacionado", payload).
  // The channel already delivers to the client as soon as something is published.
  app.get<{ Params: { id: string } }>("/stream/chips/:id/session", (req, reply) => {
    const channel = openSseChannel(req, reply);
    const off = bus.subscribe({
      topic: Topics.chipSession(req.params.id),
      send: channel.send,
    });
    req.raw.on("close", off);
  });

  // ── /stream/chips — live balance + session status of ALL chips ────────────
  // WIRE-RUNTIME: orchestration publishes balance debit / session change to
  // Topicos.chipsTodos() ("saldo" | "sessao").
  app.get("/stream/chips", (req, reply) => {
    const channel = openSseChannel(req, reply);
    const off = bus.subscribe({
      topic: Topics.chipsAll(),
      send: channel.send,
    });
    req.raw.on("close", off);
  });

  // ── /stream/disparos/:id — live send status per group (N/M) ───────────────
  // WIRE-RUNTIME: the queue's terminal feedback publishes to Topicos.disparo(id)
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
