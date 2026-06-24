// Config de testes do @divulga/domain.
//
// Vários arquivos de teste deste pacote são de INTEGRAÇÃO: rodam contra o mesmo
// Postgres (DATABASE_URL) e compartilham a CONTA_PADRAO, com beforeEach/afterEach
// que faz `limpar()` (deleteMany de pedido/despacho/grupo/chip/saldo/lease). Se o
// vitest rodar os arquivos em PARALELO (default), os ciclos de limpeza de um
// arquivo apagam as fixtures do outro no meio do voo → FK violations e linhas
// sumidas. Serializamos a execução por arquivo (um único fork, sem paralelismo de
// arquivos) p/ que cada suíte de integração tenha o banco só p/ si.
//
// Testes puros (cadencia/message-id/atribuidor/runner) não tocam o banco e são
// rápidos; serializá-los custa pouco e elimina a corrida.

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
