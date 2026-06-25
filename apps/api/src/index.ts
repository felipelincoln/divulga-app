// @divulga/api — ENTRY POINT. Binds the port ONLY when run directly
// (`node dist/index.js` / `tsx watch src/index.ts`). Importing this module does NOT
// start anything — use `createServer()` (server.ts) to assemble without listening.

import { createServer } from "./server.js";

export const APP_NAME = "@divulga/api";

export { createServer } from "./server.js";
export { appRouter } from "./app.js";
export type { AppRouter } from "./app.js";

/** Starts the HTTP server. Called only on direct boot. */
export async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "0.0.0.0";
  const app = await createServer({ logger: true });
  await app.listen({ port, host });
  app.log.info(`[${APP_NAME}] listening on http://${host}:${port}`);
}

// ESM: detects direct execution (not import). Binds the port only in that case.
const runDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === `file://${process.argv[1]}`;

if (runDirectly) {
  main().catch((err) => {
    console.error(`[${APP_NAME}] falha ao subir:`, err);
    process.exit(1);
  });
}
