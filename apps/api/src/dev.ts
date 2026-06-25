// @divulga/api — DEV all-in-one ENTRY. NOT imported in prod.
//
// Brings up Fastify + the worker loops in the SAME process → an in-memory shared
// SseBus (no Redis): the worker publishes to `bus.publish(...)` and the SSE
// connection open in Fastify receives it, because both live in the same heap.
//
// In PROD these are 2+ processes (apps/api/src/index.ts = Fastify only, N
// replicas; apps/workers/src/index.ts = loops only, 1 singleton replica) and the
// SseBus becomes an adapter over Redis pub/sub (// WIRE-PROD). The new SseBus()
// vs new SseBusRedis() choice would key off process.env.REDIS_URL here.
//
// The `createSsePublisher` bridge is the ONLY point that knows `bus`+`Topics`;
// the worker depends only on the `SsePublisher` contract (@divulga/workers),
// never on @divulga/api — the dependency stays one-directional (api → workers in
// dev).
//
// REDIRECTOR / INVITE e2e (C14b): this all-in-one brings up api + loops, but NOT
// the redirector — it's its OWN app/replica (apps/redirector, port 8080),
// stateless and high-RPS, and stays so in dev too to be faithful to prod (option
// (B) of the DESIGN). For the end-to-end invite flow, bring up BOTH in parallel:
// `pnpm dev` (root) runs @divulga/api + @divulga/redirector together. The
// `/c/:slug` click is served by the redirector (8080); the `grupo_invite_cache`
// it reads is populated by the C14a scheduler, which runs in THIS process's LOOPS
// (startOrchestration). Without C14a having run ≥1× (admin chip online + read),
// every click falls into `sem_grupo` → waiting page (honest capacity-exhausted,
// not a bug). // WIRE-PROD: in prod redirector and worker are separate processes.

import { createServer } from "./server.js";
import { SseBus, Topics } from "./sse.js";
import { startOrchestration, type SsePublisher } from "@divulga/workers";

export const APP_NAME = "@divulga/api[dev]";

/** Thin SsePublisher → SseBus + Topics bridge (the runtime edge). */
export function createSsePublisher(bus: SseBus): SsePublisher {
  return {
    session(chipId, event, data) {
      // per-chip channel (/stream/chips/:id/session): QR/open/logged_out/parked.
      bus.publish(Topics.chipSession(chipId), event, data);
      // global channel (/stream/chips): session status of ALL.
      bus.publish(Topics.chipsAll(), "sessao", { chipId, event, data });
    },
    balance(chipId, remaining, day) {
      // live balance debit (/stream/chips).
      bus.publish(Topics.chipsAll(), "saldo", { chipId, remaining, day });
    },
    blastTerminal(blastId, groupId, status) {
      // per-group terminal status of the quick blast (/stream/disparos/:id). The
      // client aggregates N/M.
      bus.publish(Topics.blast(blastId), "grupo", { groupId, status });
    },
  };
}

export async function main(): Promise<void> {
  // Process-level safety net: a discarded promise rejection (e.g. a fire-and-forget
  // runner that dies) or an uncaught throw must be LOGGED, not vanish silently —
  // that silence is exactly what hid the runner-stall bug. Log-only; the
  // signal-driven graceful shutdown below stays the only exit path.
  process.on("unhandledRejection", (err) =>
    console.error(`[${APP_NAME}] unhandledRejection:`, err),
  );
  process.on("uncaughtException", (err) =>
    console.error(`[${APP_NAME}] uncaughtException:`, err),
  );

  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "0.0.0.0";

  const bus = new SseBus(); // the SAME instance for api and workers (in-memory).
  const ac = new AbortController(); // the ROOT shutdown AbortController.

  const app = await createServer({ bus, logger: true });
  await app.listen({ port, host });
  app.log.info(`[${APP_NAME}] listening on http://${host}:${port} (api + loops)`);

  const orq = await startOrchestration({
    signal: ac.signal,
    publisher: createSsePublisher(bus),
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    ac.abort(); // cancels all while(!signal.aborted) + sleeps.
    await orq.stop(); // stops in the reverse order of boot.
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
