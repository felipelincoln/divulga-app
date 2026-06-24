// Runner do seed (chamado por `prisma db seed` / `pnpm db:seed`).
// A lógica vive em src/seed.ts (reutilizável); aqui só instanciamos o client
// e fechamos a conexão.

import { PrismaClient } from "@prisma/client";
import { seed } from "../src/seed.js";

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    await seed(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
