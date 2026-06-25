// @divulga/db — reusable seed.
//
// Creates the default account (DEFAULT_ACCOUNT) with timezone America/Sao_Paulo,
// default active window (24h) and default cooldown (12h); and 1 default From/To
// template. Does NOT create a real chip (dev = fake/fake; the chip appears on
// pairing via QR).
//
// Runs inside withAccount(DEFAULT_ACCOUNT): under FORCE RLS, with app.account_id
// unset the WITH CHECK would reject the INSERTs. Idempotent: upsert/find by key.

import { randomBytes } from "node:crypto";

import { PrismaClient, DEFAULT_ACCOUNT, withAccount } from "./client.js";

const DEFAULT_FROM_TO_TEMPLATE = [
  "🔥 *$nome_produto*",
  "",
  "{{cupom}}De: ~$preco~",
  "Por: *$preco_com_cupom* 🎟️ Cupom: $cupom{{/cupom}}{{^cupom}}💰 *$preco*{{/cupom}}",
  "",
  "🛒 $link_produto",
].join("\n");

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
          // Default active window: the whole day (chips operate 24h).
          chipsActiveWindow: { hour_start: 0, hour_end: 24 },
          status: "active",
          // Secret salt to pseudonymize member identities (HMAC). Generated once
          // on creation; NOT on update (don't clobber). Existing: backfill in migration.
          metricSalt: randomBytes(32).toString("hex"),
        },
      });

      // Default template (From/To). Looks up by name within the account; creates if missing.
      const existing = await tx.template.findFirst({
        where: { accountId: account.id, name: "Padrão De/Por" },
      });

      if (!existing) {
        await tx.template.create({
          data: {
            accountId: account.id,
            name: "Padrão De/Por",
            body: DEFAULT_FROM_TO_TEMPLATE,
            version: 1,
            validated: true,
            state: "active",
          },
        });
      }

      // Dev: no real chip — the chip is born on pairing via QR (fake/fake in dev).
      console.log(`[seed] default account ready: ${account.id}`);
    },
    prisma,
  );
}
