// Repos com cache — a verdade durável dos dados Shopee (@divulga/db + withConta).
//
// Quatro caches (01-data-model §4-5):
//  - produto_canonico   : get-or-create por (shop_id × item_id), CROSS-CONTA
//                         (sem conta_id, sem RLS) — 1× por produto, dado+imagem.
//  - resolucao_cache    : por (conta × link_cru_hash) — não re-resolver o mesmo.
//  - link_afiliado_cache: get-or-create por (conta × produto × campanha × grupo)
//                         — subId1=campanha e subId2=grupo baked-in; idempotente.
//  - subid_mapa         : (conta × subid2) → grupo, APPEND-ONLY (subId2 nunca
//                         reusado p/ outro grupo — relatórios atrasados até 90d
//                         resolvem ao grupo original).
//
// get-or-create é IDEMPOTENTE via upsert (ON CONFLICT DO NOTHING + re-leitura):
// numa corrida, o 2º writer não duplica e enxerga o link/produto do 1º.

import type { Prisma, PrismaClient } from "@divulga/db";
import { prisma as prismaSingleton, withConta } from "@divulga/db";

import type { ProdutoCanonico } from "./types.js";
import { hashLinkCru } from "./hash.js";

// ────────────────────────────────────────────────────────────────────────────
// produto_canonico — CROSS-CONTA (sem RLS)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Get-or-create do produto canônico por (shop_id, item_id). É compartilhado
 * ENTRE contas (sem conta_id) — corta a maioria das chamadas à chave central.
 * Idempotente: numa corrida, o conflito no UNIQUE(shop_id,item_id) faz o 2º
 * writer re-ler a linha do 1º (mesmo `id`).
 *
 * NÃO roda sob withConta (a tabela não tem conta_id / RLS). Usa o client direto.
 */
export async function getOrCreateProdutoCanonico(
  prod: ProdutoCanonico,
  client: PrismaClient = prismaSingleton,
): Promise<{ id: string }> {
  const existente = await client.produtoCanonico.findUnique({
    where: { shopId_itemId: { shopId: prod.shopId, itemId: prod.itemId } },
    select: { id: true },
  });
  if (existente) {
    // Atualiza o dado fresco (degradado→resolvido, preço novo) sem mexer no id.
    await client.produtoCanonico.update({
      where: { id: existente.id },
      data: dadosProduto(prod),
    });
    return existente;
  }
  try {
    const criado = await client.produtoCanonico.create({
      data: { shopId: prod.shopId, itemId: prod.itemId, ...dadosProduto(prod) },
      select: { id: true },
    });
    return criado;
  } catch (e) {
    // corrida: outro writer criou entre o findUnique e o create → re-lê.
    if (ehConflitoUnico(e)) {
      const agora = await client.produtoCanonico.findUnique({
        where: { shopId_itemId: { shopId: prod.shopId, itemId: prod.itemId } },
        select: { id: true },
      });
      if (agora) return agora;
    }
    throw e;
  }
}

function dadosProduto(prod: ProdutoCanonico) {
  return {
    nome: prod.nome,
    precoMin: prod.precoMin ?? null,
    imagemUrl: prod.imagemUrl,
    comissaoRate: prod.comissaoRate ?? null,
    shopName: prod.shopName,
    degradado: prod.degradado,
    resolvidoEm: new Date(),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// resolucao_cache — por (conta × link_cru_hash), sob RLS
// ────────────────────────────────────────────────────────────────────────────

export type ResolucaoDesfechoDb = "resolvido" | "invalido_definitivo" | "falha_transitoria";

export interface RegistroResolucao {
  desfecho: ResolucaoDesfechoDb;
  produtoCanonicoId?: string | null;
  tentativas?: number;
  proximaTentativaEm?: Date | null;
}

/** Lê o cache de resolução por (conta, link). `null` se não resolvido ainda. */
export async function lerResolucao(
  contaId: string,
  linkCru: string,
  client: PrismaClient = prismaSingleton,
): Promise<{ desfecho: ResolucaoDesfechoDb; produtoCanonicoId: string | null; tentativas: number } | null> {
  const hash = hashLinkCru(linkCru);
  return withConta(
    contaId,
    async (tx) => {
      const r = await tx.resolucaoCache.findUnique({
        where: { contaId_linkCruHash: { contaId, linkCruHash: hash } },
        select: { desfecho: true, produtoCanonicoId: true, tentativas: true },
      });
      return r as
        | { desfecho: ResolucaoDesfechoDb; produtoCanonicoId: string | null; tentativas: number }
        | null;
    },
    client,
  );
}

/** Upsert do cache de resolução por (conta, link). */
export async function gravarResolucao(
  contaId: string,
  linkCru: string,
  reg: RegistroResolucao,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  const hash = hashLinkCru(linkCru);
  await withConta(
    contaId,
    async (tx) => {
      await tx.resolucaoCache.upsert({
        where: { contaId_linkCruHash: { contaId, linkCruHash: hash } },
        create: {
          contaId,
          linkCruHash: hash,
          desfecho: reg.desfecho,
          produtoCanonicoId: reg.produtoCanonicoId ?? null,
          tentativas: reg.tentativas ?? 0,
          proximaTentativaEm: reg.proximaTentativaEm ?? null,
        },
        update: {
          desfecho: reg.desfecho,
          produtoCanonicoId: reg.produtoCanonicoId ?? null,
          tentativas: reg.tentativas ?? 0,
          proximaTentativaEm: reg.proximaTentativaEm ?? null,
        },
      });
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// link_afiliado_cache — get-or-create por (conta × produto × campanha × grupo)
// ────────────────────────────────────────────────────────────────────────────

export interface ChaveLinkAfiliado {
  contaId: string;
  produtoCanonicoId: string;
  campanhaId: string;
  grupoId: string;
}

/**
 * Get-or-create ATÔMICO do link de afiliado. `gerar()` só roda no MISS — assim
 * uma corrida não gera o link duas vezes (o 2º writer reusa o do 1º via
 * ON CONFLICT DO NOTHING + re-leitura) E nunca devolve o link de outra campanha
 * (subId1=campanha está na chave). (integracao-shopee §subId/§Garantias.)
 */
export async function getOrCreateLinkAfiliado(
  chave: ChaveLinkAfiliado,
  gerar: () => Promise<string>,
  client: PrismaClient = prismaSingleton,
): Promise<{ shortLink: string; criadoAgora: boolean }> {
  const where = {
    contaId_produtoCanonicoId_campanhaId_grupoId: { ...chave },
  };

  // HIT?
  const hit = await withConta(
    chave.contaId,
    (tx) => tx.linkAfiliadoCache.findUnique({ where, select: { shortLink: true } }),
    client,
  );
  if (hit) return { shortLink: hit.shortLink, criadoAgora: false };

  // MISS → gera FORA da transação (chamada de rede), depois insere idempotente.
  const shortLink = await gerar();

  try {
    return await withConta(
      chave.contaId,
      async (tx) => {
        const criado = await tx.linkAfiliadoCache.create({
          data: { ...chave, shortLink },
          select: { shortLink: true },
        });
        return { shortLink: criado.shortLink, criadoAgora: true };
      },
      client,
    );
  } catch (e) {
    if (ehConflitoUnico(e)) {
      // corrida: outro writer inseriu primeiro → reusa o link DELE (e descarta
      // o que acabamos de gerar). A re-leitura roda numa transação NOVA — a
      // anterior foi abortada pelo conflito (Postgres 25P02). Determinístico:
      // a PK (conta,produto,campanha,grupo) garante que o vencedor existe.
      const agora = await withConta(
        chave.contaId,
        (tx) => tx.linkAfiliadoCache.findUnique({ where, select: { shortLink: true } }),
        client,
      );
      if (agora) return { shortLink: agora.shortLink, criadoAgora: false };
    }
    throw e;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// subid_mapa — append-only por (conta × subid2)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Registra o mapa subId2→grupo de forma APPEND-ONLY: se o subId2 já existe, NÃO
 * sobrescreve (um subId2 nunca é reusado p/ outro grupo). Idempotente: regravar
 * o MESMO (subid2→grupo) é no-op.
 */
export async function registrarSubidMapa(
  contaId: string,
  subid2: string,
  grupoId: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withConta(
    contaId,
    async (tx) => {
      // ON CONFLICT DO NOTHING: nunca sobrescreve o grupo de um subId2 existente.
      await tx.subidMapa.upsert({
        where: { contaId_subid2: { contaId, subid2 } },
        create: { contaId, subid2, grupoId },
        update: {}, // append-only: não toca o grupo existente
      });
    },
    client,
  );
}

/**
 * Registra o mapa subId1→campanha de forma APPEND-ONLY (espelha registrarSubidMapa
 * p/ subId2→grupo). O pipeline grava subId1 = subIdSeguro(campanha_id) — lossy e
 * namespaced —, então a reconciliação precisa deste mapa inverso p/ resolver o
 * campanha_id interno do utmContent. Idempotente: regravar o mesmo par é no-op;
 * nunca sobrescreve o campanha de um subId1 existente (relatórios atrasados até
 * 90d resolvem à campanha original).
 */
export async function registrarSubidCampanhaMapa(
  contaId: string,
  subid1: string,
  campanhaId: string,
  client: PrismaClient = prismaSingleton,
): Promise<void> {
  await withConta(
    contaId,
    async (tx) => {
      await tx.subidCampanhaMapa.upsert({
        where: { contaId_subid1: { contaId, subid1 } },
        create: { contaId, subid1, campanhaId },
        update: {}, // append-only: não toca a campanha existente.
      });
    },
    client,
  );
}

/** Lê o campanha_id de um subId1 (pra reconciliar o relatório de comissão). */
export async function lerSubidCampanhaMapa(
  contaId: string,
  subid1: string,
  client: PrismaClient = prismaSingleton,
): Promise<string | null> {
  return withConta(
    contaId,
    async (tx) => {
      const r = await tx.subidCampanhaMapa.findUnique({
        where: { contaId_subid1: { contaId, subid1 } },
        select: { campanhaId: true },
      });
      return r?.campanhaId ?? null;
    },
    client,
  );
}

/** Lê o grupo de um subId2 (pra reconciliar o relatório de comissão). */
export async function lerSubidMapa(
  contaId: string,
  subid2: string,
  client: PrismaClient = prismaSingleton,
): Promise<string | null> {
  return withConta(
    contaId,
    async (tx) => {
      const r = await tx.subidMapa.findUnique({
        where: { contaId_subid2: { contaId, subid2 } },
        select: { grupoId: true },
      });
      return r?.grupoId ?? null;
    },
    client,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// helpers
// ────────────────────────────────────────────────────────────────────────────

/** `true` se o erro é violação de unique constraint do Prisma (P2002). */
export function ehConflitoUnico(e: unknown): e is Prisma.PrismaClientKnownRequestError {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: string }).code === "P2002"
  );
}
