// @divulga/api — ENTRY DEV all-in-one. NÃO importado em prod.
//
// Sobe Fastify + os loops dos workers no MESMO processo → SseBus compartilhado
// em memória (sem Redis): o worker publica em `bus.publicar(...)` e a conexão
// SSE aberta no Fastify recebe, porque os dois vivem no mesmo heap.
//
// Em PROD estes são 2+ processos (apps/api/src/index.ts = só Fastify, N réplicas;
// apps/workers/src/index.ts = só loops, 1 réplica singleton) e o SseBus vira um
// adaptador sobre Redis pub/sub (// WIRE-PROD). A escolha new SseBus() vs
// new SseBusRedis() seria por process.env.REDIS_URL aqui.
//
// A ponte `criarPublicadorSse` é o ÚNICO ponto que conhece `bus`+`Topicos`; o
// worker depende só do contrato `PublicadorSse` (@divulga/workers), nunca de
// @divulga/api — a dependência fica num sentido só (api → workers em dev).
//
// REDIRECTOR / e2e de CONVITE (C14b): este all-in-one sobe api + loops, mas NÃO
// o redirector — ele é um app/réplica PRÓPRIA (apps/redirector, porta 8080),
// stateless e de alto RPS, e fica assim também em dev p/ ser fiel a prod (opção
// (B) do DESIGN). Para o fluxo de convite ponta-a-ponta, suba os DOIS em
// paralelo: `pnpm dev` (raiz) roda @divulga/api + @divulga/redirector juntos.
// O clique `/c/:slug` é servido pelo redirector (8080); o `grupo_invite_cache`
// que ele lê é populado pelo scheduler C14a, que roda nos LOOPS deste processo
// (iniciarOrquestracao). Sem o C14a ter rodado ≥1× (chip admin online + leitura),
// todo clique cai em `sem_grupo` → página de espera (capacidade esgotada honesta,
// não bug). // WIRE-PROD: em prod redirector e worker são processos separados.

import { createServer } from "./server.js";
import { SseBus, Topics } from "./sse.js";
import { startOrchestration, type SsePublisher } from "@divulga/workers";

export const APP_NAME = "@divulga/api[dev]";

/** Ponte fina PublicadorSse → SseBus + Topicos (a borda de runtime). */
export function createSsePublisher(bus: SseBus): SsePublisher {
  return {
    session(chipId, event, data) {
      // canal por-chip (/stream/chips/:id/session): QR/open/logged_out/estacionado.
      bus.publish(Topics.chipSession(chipId), event, data);
      // canal global (/stream/chips): status de sessão de TODOS.
      bus.publish(Topics.chipsAll(), "sessao", { chipId, event, data });
    },
    balance(chipId, remaining, day) {
      // débito de saldo ao vivo (/stream/chips).
      bus.publish(Topics.chipsAll(), "saldo", { chipId, remaining, day });
    },
    blastTerminal(blastId, groupId, status) {
      // status terminal por grupo do disparo rápido (/stream/disparos/:id). O
      // cliente agrega N/M.
      bus.publish(Topics.blast(blastId), "grupo", { groupId, status });
    },
  };
}

export async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "0.0.0.0";

  const bus = new SseBus(); // a MESMA instância p/ api e workers (in-memory).
  const ac = new AbortController(); // AbortController RAIZ do shutdown.

  const app = await createServer({ bus, logger: true });
  await app.listen({ port, host });
  app.log.info(`[${APP_NAME}] ouvindo em http://${host}:${port} (api + loops)`);

  const orq = await startOrchestration({
    signal: ac.signal,
    publisher: createSsePublisher(bus),
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    ac.abort(); // cancela todos os while(!sinal.aborted) + sleeps.
    await orq.stop(); // para na ordem inversa do boot.
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const runDirectly =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (runDirectly) {
  main().catch((err) => {
    console.error(`[${APP_NAME}] falha ao subir:`, err);
    process.exit(1);
  });
}
