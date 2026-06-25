// @divulga/db — reusable seed.
//
// Creates the default account (DEFAULT_ACCOUNT) with timezone America/Sao_Paulo
// and default cooldown (12h). Does NOT create a real chip (dev = fake/fake; the
// chip appears on pairing via QR). Templates are inline on campaigns now — no
// standalone Template seed.
//
// Runs inside withAccount(DEFAULT_ACCOUNT): under FORCE RLS, with app.account_id
// unset the WITH CHECK would reject the INSERTs. Idempotent: upsert/find by key.

import { randomBytes } from "node:crypto";

import { PrismaClient, DEFAULT_ACCOUNT, withAccount } from "./client.js";

export async function seed(prisma: PrismaClient): Promise<void> {
  await withAccount(
    DEFAULT_ACCOUNT,
    async (tx) => {
      const account = await tx.account.upsert({
        where: { id: DEFAULT_ACCOUNT },
        update: {},
        create: {
          id: DEFAULT_ACCOUNT,
          name: "Conta padrão",
          timezone: "America/Sao_Paulo",
          // 12h in ms — default per-account cooldown.
          cooldownDurationMs: 12 * 60 * 60 * 1000,
          status: "active",
          // Secret salt to pseudonymize member identities (HMAC). Generated once
          // on creation; NOT on update (don't clobber). Existing: backfill in migration.
          metricSalt: randomBytes(32).toString("hex"),
        },
      });

      // Dev: no real chip — the chip is born on pairing via QR (fake/fake in dev).
      console.log(`[seed] default account ready: ${account.id}`);
    },
    prisma,
  );
}
