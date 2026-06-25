// @divulga/redirector — Fastify, pure HTTP, OUTSIDE tRPC, stateless, high RPS.
//
// The click-tracking edge. Two paths (pure logic in @divulga/domain/redirect;
// here just adapters + HTTP parsing):
//
//   GET /r/:batch_id/:grupo_id/:token  → PRODUCT click  → 302 real link
//   GET /c/:convite_link/:origem?      → CAPTURE click  → 302 group invite
//
// Stateless: each request opens its own withAccount transaction (RLS) and closes
// it. Holds no state between requests → horizontal scaling without coordination.

import { createServer } from "./server.js";

export const APP_NAME = "@divulga/redirector";

const PORT = Number(process.env.REDIRECTOR_PORT ?? 8080);
const HOST = process.env.REDIRECTOR_HOST ?? "0.0.0.0";

async function main(): Promise<void> {
  const app = await createServer();
  await app.listen({ port: PORT, host: HOST });
  app.log.info(`[${APP_NAME}] listening on ${HOST}:${PORT}`);
}

// Only starts the server when executed directly (not when imported in a test).
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[${APP_NAME}] failed to start:`, err);
    process.exit(1);
  });
}
