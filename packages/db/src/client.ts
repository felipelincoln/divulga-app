// @divulga/db — PrismaClient + helper de RLS por conta_id.
//
// RLS (Row-Level Security) é habilitado nas tabelas de domínio com policy
// USING (conta_id = current_setting('app.account_id')::uuid). Toda query
// operacional precisa rodar dentro de uma transação que setou `app.account_id`
// via `SET LOCAL` — é o que `withConta` faz.
//
// Single-workspace agora (sem auth): conta_id = CONTA_PADRAO (env). Mas o eixo
// multi-tenant já atravessa tudo, então a RLS é ligada desde o início (decisão
// 01-data-model: "ligar RLS por conta_id já, mesmo com uma conta implícita").

import { PrismaClient, Prisma } from "@prisma/client";

// Reexporta tudo do client gerado (PrismaClient, Prisma, tipos de modelo, enums).
export * from "@prisma/client";

/**
 * Cliente Prisma singleton (reusado entre hot-reloads em dev).
 */
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma: PrismaClient =
  globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

/**
 * conta_id padrão (single-workspace). Lido de env; fallback é um uuid fixo
 * usado pelo seed e pelo dev.
 */
export const DEFAULT_ACCOUNT: string =
  process.env.DEFAULT_ACCOUNT ?? "00000000-0000-0000-0000-000000000001";

/**
 * Executa `fn` dentro de uma transação que aplica `SET LOCAL app.account_id`,
 * ativando as policies de RLS para a conta dada. Use SEMPRE que tocar tabelas
 * de domínio sob RLS.
 *
 *   await withConta(contaId, (tx) => tx.campanha.findMany());
 *
 * `SET LOCAL` é escopado à transação — ao terminar (commit/rollback) o setting
 * é descartado, evitando vazamento de tenant entre requisições.
 */
export async function withAccount<T>(
  accountId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  client: PrismaClient = prisma,
  // Override dos defaults do Prisma (5s/2s). Transações grandes (ex.: reconcile
  // de membros de centenas de grupos) precisam de mais — senão P2028 reverte tudo.
  opts?: { timeout?: number; maxWait?: number },
): Promise<T> {
  return client.$transaction(
    async (tx) => {
      // set_config(name, value, is_local=true) == SET LOCAL, mas parametrizável
      // com segurança (evita injeção no nome/valor do setting).
      await tx.$executeRaw`SELECT set_config('app.account_id', ${accountId}, true)`;
      return fn(tx);
    },
    opts,
  );
}
