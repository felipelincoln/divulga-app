// Seed runner (invoked by `prisma db seed` / `pnpm db:seed`).
// The logic lives in src/seed.ts (reusable); here we only instantiate the client
// and close the connection.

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
