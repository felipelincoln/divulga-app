// @divulga/redirector — Fastify, HTTP puro, FORA do tRPC, stateless, alto RPS.
//
// Borda do tracking de cliques. Dois caminhos (lógica pura em
// @divulga/domain/redirect; aqui só adapters + parsing HTTP):
//
//   GET /r/:batch_id/:grupo_id/:token  → clique de PRODUTO  → 302 link real
//   GET /c/:convite_link/:origem?      → clique de CAPTAÇÃO → 302 convite grupo
//
// Stateless: cada request abre sua própria transação withConta (RLS) e fecha.
// Não guarda estado entre requests → escala horizontal sem coordenação.

import { createServer } from "./server.js";

export const APP_NAME = "@divulga/redirector";

const PORT = Number(process.env.REDIRECTOR_PORT ?? 8080);
const HOST = process.env.REDIRECTOR_HOST ?? "0.0.0.0";

async function main(): Promise<void> {
  const app = await createServer();
  await app.listen({ port: PORT, host: HOST });
  app.log.info(`[${APP_NAME}] ouvindo em ${HOST}:${PORT}`);
}

// Só sobe o servidor quando executado direto (não ao ser importado em teste).
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[${APP_NAME}] falhou ao subir:`, err);
    process.exit(1);
  });
}
