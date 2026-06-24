// @divulga/api — ENTRY POINT. Sobe a porta SÓ quando executado direto
// (`node dist/index.js` / `tsx watch src/index.ts`). Importar este módulo NÃO
// sobe nada — use `createServer()` (server.ts) p/ montar sem escutar.

import { createServer } from "./server.js";

export const APP_NAME = "@divulga/api";

export { createServer } from "./server.js";
export { appRouter } from "./app.js";
export type { AppRouter } from "./app.js";

/** Sobe o servidor HTTP. Chamado só no boot direto. */
export async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "0.0.0.0";
  const app = await createServer({ logger: true });
  await app.listen({ port, host });
  app.log.info(`[${APP_NAME}] ouvindo em http://${host}:${port}`);
}

// ESM: detecta execução direta (não importação). Sobe a porta só nesse caso.
const executadoDireto =
  process.argv[1] !== undefined &&
  import.meta.url === `file://${process.argv[1]}`;

if (executadoDireto) {
  main().catch((err) => {
    console.error(`[${APP_NAME}] falha ao subir:`, err);
    process.exit(1);
  });
}
