// @divulga/db — seed reutilizável.
//
// Cria a conta padrão (CONTA_PADRAO) com fuso America/Sao_Paulo, janela ativa
// default (24h) e cooldown default (12h); e 1 template default De/Por. NÃO cria
// chip real (dev = fake/fake; o chip surge ao parear via QR).
//
// Roda dentro de withConta(CONTA_PADRAO): sob FORCE RLS, sem app.account_id setado
// o WITH CHECK rejeitaria os INSERTs. Idempotente: upsert/find por chave.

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
          // 12h em ms — cooldown default por conta.
          cooldownDurationMs: 12 * 60 * 60 * 1000,
          // Janela ativa default: o dia inteiro (chips operam 24h).
          chipsActiveWindow: { hour_start: 0, hour_end: 24 },
          status: "active",
          // Salt secreto p/ pseudonimizar identidades de membro (HMAC). Gerado 1×
          // na criação; NÃO no update (não clobrar). Existentes: backfill na migração.
          metricSalt: randomBytes(32).toString("hex"),
        },
      });

      // Template default (De/Por). Procura por nome dentro da conta; cria se faltar.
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

      // Dev: nada de chip real — o chip nasce ao parear via QR (fake/fake no dev).
      console.log(`[seed] conta padrão pronta: ${account.id}`);
    },
    prisma,
  );
}
