// @divulga/db — seed reutilizável.
//
// Cria a conta padrão (CONTA_PADRAO) com fuso America/Sao_Paulo, janela ativa
// default (24h) e cooldown default (12h); e 1 template default De/Por. NÃO cria
// chip real (dev = fake/fake; o chip surge ao parear via QR).
//
// Roda dentro de withConta(CONTA_PADRAO): sob FORCE RLS, sem app.conta_id setado
// o WITH CHECK rejeitaria os INSERTs. Idempotente: upsert/find por chave.

import { randomBytes } from "node:crypto";

import { PrismaClient, CONTA_PADRAO, withConta } from "./client.js";

const TEMPLATE_DEFAULT_DE_POR = [
  "🔥 *$nome_produto*",
  "",
  "{{cupom}}De: ~$preco~",
  "Por: *$preco_com_cupom* 🎟️ Cupom: $cupom{{/cupom}}{{^cupom}}💰 *$preco*{{/cupom}}",
  "",
  "🛒 $link_produto",
].join("\n");

export async function seed(prisma: PrismaClient): Promise<void> {
  await withConta(
    CONTA_PADRAO,
    async (tx) => {
      const conta = await tx.conta.upsert({
        where: { id: CONTA_PADRAO },
        update: {},
        create: {
          id: CONTA_PADRAO,
          nome: "Conta padrão",
          fuso: "America/Sao_Paulo",
          // 12h em ms — cooldown default por conta.
          cooldownDuracaoMs: 12 * 60 * 60 * 1000,
          // Janela ativa default: o dia inteiro (chips operam 24h).
          janelaAtivaChips: { hora_ini: 0, hora_fim: 24 },
          status: "ativa",
          // Salt secreto p/ pseudonimizar identidades de membro (HMAC). Gerado 1×
          // na criação; NÃO no update (não clobrar). Existentes: backfill na migração.
          metricaSalt: randomBytes(32).toString("hex"),
        },
      });

      // Template default (De/Por). Procura por nome dentro da conta; cria se faltar.
      const existente = await tx.template.findFirst({
        where: { contaId: conta.id, nome: "Padrão De/Por" },
      });

      if (!existente) {
        await tx.template.create({
          data: {
            contaId: conta.id,
            nome: "Padrão De/Por",
            corpo: TEMPLATE_DEFAULT_DE_POR,
            version: 1,
            validado: true,
            estado: "ativo",
          },
        });
      }

      // Dev: nada de chip real — o chip nasce ao parear via QR (fake/fake no dev).
      console.log(`[seed] conta padrão pronta: ${conta.id}`);
    },
    prisma,
  );
}
