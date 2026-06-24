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

import { onNotificacao } from "@divulga/domain";
import type { NotificacaoEvento } from "@divulga/domain";

// ─────────────────────────────────────────────────────────────────────────────
// Barramento interno: tópico string → conjunto de conexões SSE abertas.
// Fontes de runtime publicam aqui; cada conexão é um assinante de UM tópico.
// ─────────────────────────────────────────────────────────────────────────────

interface SseConexao {
  topico: string;
  enviar: (evento: string, dados: unknown) => void;
}

export class SseBus {
  private readonly conexoes = new Map<string, Set<SseConexao>>();
  // Último evento por tópico, p/ REPLAY ao novo assinante: quem abre o dialog
  // DEPOIS do evento (ex.: o QR atual, o estado de sessão) já vê o estado
  // corrente sem esperar a próxima emissão. Como o cache guarda o ÚLTIMO evento,
  // após o chip parear (`open`) ele substitui o `qr` — nunca replica QR velho.
  // (// WIRE-PROD: no split com Redis, o último-valor vem de um cache compartilhado.)
  private readonly ultimo = new Map<string, { evento: string; dados: unknown }>();

  assinar(c: SseConexao): () => void {
    let set = this.conexoes.get(c.topico);
    if (!set) {
      set = new Set();
      this.conexoes.set(c.topico, set);
    }
    set.add(c);
    // Replay do último evento conhecido do tópico ao recém-chegado.
    const last = this.ultimo.get(c.topico);
    if (last) {
      try {
        c.enviar(last.evento, last.dados);
      } catch {
        // conexão quebrada não derruba a assinatura.
      }
    }
    return () => {
      const s = this.conexoes.get(c.topico);
      s?.delete(c);
      if (s && s.size === 0) this.conexoes.delete(c.topico);
    };
  }

  /** Publica um evento a todos os assinantes de um tópico (WIRE-RUNTIME chama isto). */
  publicar(topico: string, evento: string, dados: unknown): void {
    this.ultimo.set(topico, { evento, dados }); // cache p/ replay no próximo assinante
    const set = this.conexoes.get(topico);
    if (!set) return;
    for (const c of set) {
      try {
        c.enviar(evento, dados);
      } catch {
        // conexão quebrada não derruba as demais.
      }
    }
  }

  /** Nº de assinantes de um tópico (observabilidade/teste). */
  contar(topico: string): number {
    return this.conexoes.get(topico)?.size ?? 0;
  }
}

/** Barramento default do processo. */
export const sseBus = new SseBus();

// Tópicos canônicos (uma função por preocupação evita strings soltas).
export const Topicos = {
  chipSession: (chipId: string) => `chip:${chipId}:session`,
  chipsTodos: () => `chips:all`,
  disparo: (disparoId: string) => `disparo:${disparoId}`,
  notificacoes: () => `notificacoes`,
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Helper: prepara a `reply` Fastify p/ SSE e devolve um `enviar` + heartbeat.
// ─────────────────────────────────────────────────────────────────────────────

interface CanalSse {
  enviar: (evento: string, dados: unknown) => void;
  encerrar: () => void;
}

function abrirCanalSse(req: FastifyRequest, reply: FastifyReply): CanalSse {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // desliga buffering de proxies (nginx).
  });
  // comentário inicial força o flush do header em alguns proxies.
  reply.raw.write(":ok\n\n");

  const enviar = (evento: string, dados: unknown): void => {
    reply.raw.write(`event: ${evento}\n`);
    reply.raw.write(`data: ${JSON.stringify(dados)}\n\n`);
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

  let encerrado = false;
  const encerrar = (): void => {
    if (encerrado) return;
    encerrado = true;
    clearInterval(heartbeat);
    try {
      reply.raw.end();
    } catch {
      /* ignore */
    }
  };

  req.raw.on("close", encerrar);
  return { enviar, encerrar };
}

// ─────────────────────────────────────────────────────────────────────────────
// Registro das rotas SSE no Fastify.
// ─────────────────────────────────────────────────────────────────────────────

export interface RegistrarSseOpts {
  bus?: SseBus;
}

export function registrarSse(app: FastifyInstance, opts: RegistrarSseOpts = {}): void {
  const bus = opts.bus ?? sseBus;

  // ── /stream/notificacoes — JÁ FUNCIONAL (hub do domínio) ──────────────────
  app.get("/stream/notificacoes", (req, reply) => {
    const canal = abrirCanalSse(req, reply);
    // Liga DIRETO ao hub de notificações do domínio: toda emissão (criada /
    // coalescida / resolvida / lida) chega aqui em tempo real.
    const off = onNotificacao((e: NotificacaoEvento) => {
      canal.enviar(e.kind, e);
    });
    req.raw.on("close", off);
  });

  // ── /stream/chips/:id/session — QR cru + open + logged_out + estacionado ──
  // WIRE-RUNTIME: a FONTE (onQr/onOpen/onLoggedOut do Transport do chip) é
  // publicada pela camada de transporte/sessão via bus.publicar(
  //   Topicos.chipSession(id), "qr"|"open"|"logged_out"|"estacionado", payload).
  // O canal já entrega ao cliente assim que algo for publicado.
  app.get<{ Params: { id: string } }>("/stream/chips/:id/session", (req, reply) => {
    const canal = abrirCanalSse(req, reply);
    const off = bus.assinar({
      topico: Topicos.chipSession(req.params.id),
      enviar: canal.enviar,
    });
    req.raw.on("close", off);
  });

  // ── /stream/chips — saldo ao vivo + status de sessão de TODOS os chips ────
  // WIRE-RUNTIME: a orquestração publica débito de saldo / mudança de sessão em
  // Topicos.chipsTodos() ("saldo" | "sessao").
  app.get("/stream/chips", (req, reply) => {
    const canal = abrirCanalSse(req, reply);
    const off = bus.assinar({
      topico: Topicos.chipsTodos(),
      enviar: canal.enviar,
    });
    req.raw.on("close", off);
  });

  // ── /stream/disparos/:id — status de envio ao vivo por grupo (N/M) ────────
  // WIRE-RUNTIME: o feedback terminal da fila publica em Topicos.disparo(id)
  // ("grupo" {grupo_id,status} | "progresso" {n,m} | "fim").
  app.get<{ Params: { id: string } }>("/stream/disparos/:id", (req, reply) => {
    const canal = abrirCanalSse(req, reply);
    const off = bus.assinar({
      topico: Topicos.disparo(req.params.id),
      enviar: canal.enviar,
    });
    req.raw.on("close", off);
  });
}
