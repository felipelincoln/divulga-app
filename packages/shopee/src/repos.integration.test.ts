// Integração: caches Shopee (@divulga/db + withConta) — get-or-create idempotente.
//
// Roda contra o Postgres real (DATABASE_URL), como os testes da fila/despacho.
// Cobre: produto_canonico get-or-create cross-conta; resolucao_cache por conta;
// link_afiliado_cache get-or-create por (conta,produto,campanha,grupo); subid_mapa
// append-only.

import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";

import {
  getOrCreateProdutoCanonico,
  getOrCreateLinkAfiliado,
  gravarResolucao,
  lerResolucao,
  lerSubidMapa,
  registrarSubidMapa,
} from "./repos.js";
import type { ProdutoCanonico } from "./types.js";

const CONTA = CONTA_PADRAO;

function shopId(): bigint {
  // ids únicos por teste p/ não colidir no UNIQUE(shop,item) cross-conta.
  return BigInt(Math.floor(Math.random() * 1e15));
}

function produto(s: bigint, i: bigint, over: Partial<ProdutoCanonico> = {}): ProdutoCanonico {
  return {
    shopId: s,
    itemId: i,
    nome: "Produto",
    precoMin: 99.9,
    imagemUrl: "https://down-br.img.susercontent.com/x.jpg",
    comissaoRate: 0.05,
    shopName: "Loja",
    degradado: false,
    ...over,
  };
}

async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta de teste" },
  });
}

async function criarGrupo(): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.grupo.create({ data: { id, contaId: CONTA, jid: `${id}@g.us`, subject: "raia" } }),
  );
  return id;
}

async function criarCampanha(): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) => tx.campanha.create({ data: { id, contaId: CONTA, nome: "camp" } }));
  return id;
}

beforeAll(garantirConta);

beforeEach(garantirConta);

afterEach(async () => {
  await withConta(CONTA, async (tx) => {
    await tx.linkAfiliadoCache.deleteMany({});
    await tx.subidMapa.deleteMany({});
    await tx.resolucaoCache.deleteMany({});
  });
});

describe("produto_canonico — get-or-create cross-conta", () => {
  it("cria 1× por (shop,item) e reusa o mesmo id", async () => {
    const s = shopId();
    const i = shopId();
    const a = await getOrCreateProdutoCanonico(produto(s, i));
    const b = await getOrCreateProdutoCanonico(produto(s, i, { nome: "Atualizado" }));
    expect(b.id).toBe(a.id); // mesmo produto canônico

    const row = await prisma.produtoCanonico.findUnique({ where: { id: a.id } });
    expect(row?.nome).toBe("Atualizado"); // dado fresco atualizado, id estável
  });

  it("idempotente sob concorrência (Promise.all não duplica)", async () => {
    const s = shopId();
    const i = shopId();
    const [a, b, c] = await Promise.all([
      getOrCreateProdutoCanonico(produto(s, i)),
      getOrCreateProdutoCanonico(produto(s, i)),
      getOrCreateProdutoCanonico(produto(s, i)),
    ]);
    expect(b.id).toBe(a.id);
    expect(c.id).toBe(a.id);
    const count = await prisma.produtoCanonico.count({ where: { shopId: s, itemId: i } });
    expect(count).toBe(1);
  });
});

describe("resolucao_cache — por conta × link", () => {
  it("grava e lê o desfecho", async () => {
    const link = `https://shopee.com.br/product/${shopId()}/${shopId()}`;
    await gravarResolucao(CONTA, link, { desfecho: "resolvido" });
    const r = await lerResolucao(CONTA, link);
    expect(r?.desfecho).toBe("resolvido");
  });

  it("link não resolvido → null", async () => {
    expect(await lerResolucao(CONTA, "https://shopee.com.br/nunca/visto")).toBeNull();
  });
});

describe("link_afiliado_cache — get-or-create por (conta,produto,campanha,grupo)", () => {
  it("gera 1× e reusa; idempotente sob corrida (gera só uma vez)", async () => {
    const prod = await getOrCreateProdutoCanonico(produto(shopId(), shopId()));
    const campanhaId = await criarCampanha();
    const grupoId = await criarGrupo();
    const chave = { contaId: CONTA, produtoCanonicoId: prod.id, campanhaId, grupoId };

    let geracoes = 0;
    const gerar = async () => {
      geracoes++;
      return `https://s.shopee.com.br/link-${geracoes}`;
    };

    const [r1, r2, r3] = await Promise.all([
      getOrCreateLinkAfiliado(chave, gerar),
      getOrCreateLinkAfiliado(chave, gerar),
      getOrCreateLinkAfiliado(chave, gerar),
    ]);
    // todos veem o MESMO link (não devolve link de outra campanha/corrida).
    expect(r2.shortLink).toBe(r1.shortLink);
    expect(r3.shortLink).toBe(r1.shortLink);

    const count = await withConta(CONTA, (tx) =>
      tx.linkAfiliadoCache.count({ where: { contaId: CONTA, produtoCanonicoId: prod.id, campanhaId, grupoId } }),
    );
    expect(count).toBe(1);

    // chamada repetida = HIT, não gera de novo.
    const geracoesAntes = geracoes;
    const hit = await getOrCreateLinkAfiliado(chave, gerar);
    expect(hit.criadoAgora).toBe(false);
    expect(hit.shortLink).toBe(r1.shortLink);
    expect(geracoes).toBe(geracoesAntes);
  });

  it("campanhas distintas (mesmo produto×grupo) → links distintos (subId1 diferente)", async () => {
    const prod = await getOrCreateProdutoCanonico(produto(shopId(), shopId()));
    const grupoId = await criarGrupo();
    const campA = await criarCampanha();
    const campB = await criarCampanha();

    const rA = await getOrCreateLinkAfiliado(
      { contaId: CONTA, produtoCanonicoId: prod.id, campanhaId: campA, grupoId },
      async () => "https://s.shopee.com.br/A",
    );
    const rB = await getOrCreateLinkAfiliado(
      { contaId: CONTA, produtoCanonicoId: prod.id, campanhaId: campB, grupoId },
      async () => "https://s.shopee.com.br/B",
    );
    expect(rA.shortLink).toBe("https://s.shopee.com.br/A");
    expect(rB.shortLink).toBe("https://s.shopee.com.br/B"); // não colide com a outra campanha
  });
});

describe("subid_mapa — append-only", () => {
  it("nunca sobrescreve o grupo de um subId2 existente", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const subid2 = "grp" + Math.floor(Math.random() * 1e9);

    await registrarSubidMapa(CONTA, subid2, g1);
    await registrarSubidMapa(CONTA, subid2, g2); // tentativa de reuso → no-op

    expect(await lerSubidMapa(CONTA, subid2)).toBe(g1); // continua o original
  });

  it("idempotente: regravar o mesmo (subid2→grupo) é no-op", async () => {
    const g1 = await criarGrupo();
    const subid2 = "grp" + Math.floor(Math.random() * 1e9);
    await registrarSubidMapa(CONTA, subid2, g1);
    await registrarSubidMapa(CONTA, subid2, g1);
    expect(await lerSubidMapa(CONTA, subid2)).toBe(g1);
  });
});
