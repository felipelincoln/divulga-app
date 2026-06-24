// Config de testes do @divulga/shopee.
//
// `repos.integration.test.ts` roda contra o Postgres real (DATABASE_URL) e faz
// limpeza por afterEach. Serializamos a execução por arquivo (um único fork) p/
// que qualquer suíte de integração tenha o banco só p/ si — mesma postura do
// @divulga/domain. Os testes puros (assinatura/anti-ssrf/token-bucket/...) não
// tocam o banco; serializá-los custa pouco.

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    fileParallelism: false,
    pool: "forks",
    poolOptions: {
      forks: { singleFork: true },
    },
  },
});
