// Config de testes do @divulga/workers.
//
// O e2e de runtime (orquestracao.e2e.test.ts) é de INTEGRAÇÃO: roda contra o
// Postgres real (DATABASE_URL), como os testes de @divulga/domain/@divulga/queue.
// Serializamos a execução (um único fork, sem paralelismo de arquivos) p/ que a
// suíte tenha o banco só p/ si — os ciclos de limpeza não colidem com fixtures de
// outras suítes da mesma conta.

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    fileParallelism: false,
    pool: "forks",
    poolOptions: {
      forks: { singleFork: true },
    },
    // O pipeline ponta-a-ponta (connect→relay→runner→ack) usa loops dirigidos por
    // relógio + poll; dá folga ao timeout default.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
