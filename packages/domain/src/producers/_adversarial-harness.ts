// Harness COMPARTILHADO dos testes adversariais dos producers.
//
// NÃO é um *.test.ts (sem `it`) — só fixtures/helpers reusados por
// campanha/disparo/ingestao/relay.adversarial.test.ts. Roda contra o Postgres
// real (DATABASE_URL) como os demais testes de integração do pacote; o
// vitest.config serializa os arquivos (fileParallelism:false, singleFork) p/ que
// cada suíte tenha o banco só p/ si.

import { randomUUID } from "node:crypto";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import type { ContaId, GrupoId } from "@divulga/queue";
import { criarShopeeDoEnv } from "@divulga/shopee";

import type { CampanhaSnapshot, PipelineDeps } from "./tipos.js";

export const CONTA = CONTA_PADRAO;
export { prisma, withConta };

// REAL-ONLY: o cliente Shopee é o real (construído do ambiente). O fake foi
// removido — os testes adversariais exercem o pipeline com o cliente real.
export const shopee = criarShopeeDoEnv();

/** Relógio injetável mutável (cada suíte reatribui em beforeEach). */
export const clockBox = { agora: new Date("2026-06-24T12:00:00.000Z") };
export const clock = (): Date => clockBox.agora;

export function deps(): PipelineDeps {
  return { shopee, db: prisma, now: clock };
}

export async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta adversarial" },
  });
}

export async function criarGrupo(): Promise<GrupoId> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.grupo.create({ data: { id, contaId: CONTA, jid: `${id}@g.us`, subject: "raia" } }),
  );
  return id as GrupoId;
}

/** Snapshot de campanha mínimo (sem política → passagem direta no gating). */
export async function criarCampanha(
  grupos: GrupoId[],
  over: Partial<CampanhaSnapshot> = {},
): Promise<CampanhaSnapshot> {
  const campanhaId = randomUUID();
  await withConta(CONTA, async (tx) => {
    await tx.campanha.create({
      data: { id: campanhaId, contaId: CONTA, nome: "campanha adversarial", diasSemana: [] },
    });
    for (const grupoId of grupos) {
      await tx.campanhaGrupo.create({ data: { campanhaId, grupoId } });
    }
  });
  return {
    campanhaId,
    contaId: CONTA as ContaId,
    grupos,
    template: { corpo: "$nome_produto $link_produto", version: 1 },
    variaveis: [],
    cupom: null,
    preview: { titulo: true, descricao: true, imagem: "original", corFundo: "#ffffff" },
    previewModo: "card",
    converterAfiliado: false,
    cooldownDuracaoMs: 43_200_000, // 12h
    ...over,
  };
}

/** Link Shopee BR longo válido (par canônico distinto por shop/item). */
export function linkValido(shop = 123, item = 456): string {
  return `https://shopee.com.br/product/${shop}/${item}`;
}

/** Limpa todas as tabelas tocadas pelos producers (ordem FK-segura). */
export async function limpar(): Promise<void> {
  // link_afiliado_cache (cross-conta, sem RLS) tem FK p/ campanha → apaga ANTES
  // de deletar campanha (senão FK link_afiliado_cache_campanha_id_fkey).
  await prisma.linkAfiliadoCache.deleteMany({});
  await withConta(CONTA, async (tx) => {
    await tx.outbox.deleteMany({});
    await tx.reservaCooldown.deleteMany({});
    await tx.pedidoTombstone.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.disparoGrupo.deleteMany({});
    await tx.disparo.deleteMany({});
    await tx.campanhaLinkStatus.deleteMany({});
    await tx.ingestaoDedup.deleteMany({});
    await tx.campanhaGrupo.deleteMany({});
    await tx.campanha.deleteMany({});
    await tx.resolucaoCache.deleteMany({});
    await tx.subidMapa.deleteMany({});
    await tx.grupo.deleteMany({});
  });
  await prisma.produtoCanonico.deleteMany({});
}
