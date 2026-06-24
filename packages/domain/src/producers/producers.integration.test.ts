// Integração: producers (pipeline campanha + relay + disparo rápido + ingestão).
//
// Roda contra o Postgres real do docker (DATABASE_URL do env), como os demais
// testes de integração do pacote. Cobre os CAMINHOS FELIZES + as invariantes
// centrais: reserva idempotente por ciclo, pedido+outbox na mesma tx, relay
// at-least-once idempotente, disparo rápido passagem-livre, dedup de ingestão.

import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { criarFila } from "@divulga/queue";
import type { ContaId, Fila, GrupoId } from "@divulga/queue";
import type { DisparoId } from "@divulga/contracts";
import { criarFakeShopeeClient } from "@divulga/shopee";

import { processarLink } from "./pipeline.js";
import { criarWrapperPort } from "./wrapper-port.js";
import { dispararRapido } from "./disparo.js";
import { drenarOutbox } from "./relay.js";
import { onInbound } from "./ingestao.js";
import type { CampanhaSnapshot, PipelineDeps, WrapperPort } from "./tipos.js";

const CONTA = CONTA_PADRAO;
let agora = new Date("2026-06-24T12:00:00.000Z");
const clock = () => agora;

let fila: Fila;
let deps: PipelineDeps;

const shopee = criarFakeShopeeClient();

async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta de teste" },
  });
}

async function criarGrupo(): Promise<GrupoId> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.grupo.create({ data: { id, contaId: CONTA, jid: `${id}@g.us`, subject: "raia" } }),
  );
  return id as GrupoId;
}

async function criarCampanha(grupos: GrupoId[]): Promise<CampanhaSnapshot> {
  const campanhaId = randomUUID();
  await withConta(CONTA, async (tx) => {
    await tx.campanha.create({
      data: { id: campanhaId, contaId: CONTA, nome: "campanha teste", diasSemana: [] },
    });
    for (const grupoId of grupos) {
      await tx.campanhaGrupo.create({ data: { campanhaId, grupoId } });
    }
  });
  return {
    campanhaId,
    contaId: CONTA as ContaId,
    grupos,
    template: { corpo: "$nome_produto {{cupom}}com cupom $cupom{{/cupom}} $link_produto", version: 1 },
    variaveis: [],
    cupom: null,
    preview: { titulo: true, descricao: true, imagem: "original", corFundo: "#ffffff" },
    previewModo: "card",
    converterAfiliado: false,
    cooldownDuracaoMs: 43_200_000,
  };
}

// link Shopee BR longo que o FakeShopeeClient resolve p/ um produto fictício.
function linkValido(): string {
  return "https://shopee.com.br/product/123/456";
}

async function limpar(): Promise<void> {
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
    await tx.redirectWrapper.deleteMany({});
    await tx.grupo.deleteMany({});
  });
  // produto_canonico é cross-conta (sem RLS) — limpa direto.
  await prisma.produtoCanonico.deleteMany({});
}

beforeAll(async () => {
  await garantirConta();
});
beforeEach(async () => {
  agora = new Date("2026-06-24T12:00:00.000Z");
  await limpar();
  fila = criarFila({ db: prisma, now: clock });
  deps = { shopee, db: prisma, now: clock };
});
afterEach(async () => {
  await limpar();
});

describe("processarLink (pipeline campanha)", () => {
  it("caminho feliz: resolve, reserva e grava pedido+outbox por grupo", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const campanha = await criarCampanha([g1, g2]);

    const r = await processarLink(deps, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() });

    expect(r.desfecho).toBe("resolvido");
    expect(r.gruposEsperados).toBe(2);
    expect(r.gruposDisparados).toBe(2);
    expect(r.gruposEmCooldown).toBe(0);

    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    const outbox = await withConta(CONTA, (tx) => tx.outbox.findMany({}));
    const reservas = await withConta(CONTA, (tx) => tx.reservaCooldown.findMany({}));
    expect(pedidos).toHaveLength(2);
    expect(outbox).toHaveLength(2);
    expect(reservas).toHaveLength(2);
    // pedido+outbox compartilham o id_pedido determinístico.
    expect(new Set(pedidos.map((p) => p.idPedido))).toEqual(
      new Set(outbox.map((o) => o.idPedido)),
    );
  });

  it("converterAfiliado: registra subid_mapa(subIdSeguro(grupo) → grupo) p/ a reconciliação", async () => {
    // subIdSeguro: alfanum, ≤50 — a MESMA derivação que vai no link e que a
    // reconciliação usa como chave do lerSubidMapa. Usamos um shopee.conta
    // MÍNIMO (sem tocar link_afiliado_cache cross-conta — que o pacote @shopee
    // exercita em paralelo) que falha APÓS o registrarSubidMapa do pipeline, p/
    // provar que o mapa é gravado ANTES da geração do link, sem persistir cache.
    const subIdSeguro = (id: string): string => id.replace(/[^A-Za-z0-9]/g, "").slice(0, 50) || "x";
    const shopeeComConta = {
      ...shopee,
      conta: {
        geraLink: true as const,
        gerarLinkAfiliado: async () => {
          throw new Error("stop-after-subid-mapa");
        },
      },
    } as unknown as PipelineDeps["shopee"];
    const depsAfiliado: PipelineDeps = { shopee: shopeeComConta, db: prisma, now: clock };

    const g1 = await criarGrupo();
    const campanha = { ...(await criarCampanha([g1])), converterAfiliado: true };

    // o pipeline lança ao gerar o link (stub), mas o registrarSubidMapa roda ANTES.
    await expect(
      processarLink(depsAfiliado, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() }),
    ).rejects.toThrow();

    // o mapa subId2→grupo foi gravado com a chave EXATA que o relatório Shopee
    // devolverá (subIdSeguro(grupoId)) — sem isto a comissão cai em "não atribuído".
    const mapa = await withConta(CONTA, (tx) =>
      tx.subidMapa.findUnique({ where: { contaId_subid2: { contaId: CONTA, subid2: subIdSeguro(g1) } } }),
    );
    expect(mapa?.grupoId).toBe(g1);
  });

  it("idempotente por ciclo: 2ª passagem no mesmo ciclo não re-dispara", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);

    const r1 = await processarLink(deps, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() });
    const r2 = await processarLink(deps, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() });

    expect(r1.gruposDisparados).toBe(1);
    expect(r2.gruposDisparados).toBe(0);
    expect(r2.gruposEmCooldown).toBe(1);
    expect(r2.jaProcessado).toBe(true);

    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    expect(pedidos).toHaveLength(1);
  });

  it("link inválido → desfecho link_invalido, sem fan-out", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);

    const r = await processarLink(deps, {
      contaId: CONTA as ContaId,
      campanha,
      linkCru: "https://shopee.com.br/x#invalido",
    });

    expect(r.desfecho).toBe("link_invalido");
    expect(r.gruposDisparados).toBe(0);
    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    expect(pedidos).toHaveLength(0);
  });

  it("falha transitória → erro_transitorio, sem fan-out (reagendável)", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);

    const r = await processarLink(deps, {
      contaId: CONTA as ContaId,
      campanha,
      linkCru: "https://shopee.com.br/x#transitorio",
    });

    expect(r.desfecho).toBe("erro_transitorio");
    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    expect(pedidos).toHaveLength(0);
  });
});

describe("processarLink — click-tracking (redirect_wrapper)", () => {
  const SEGREDO = "segredo-de-teste-32-bytes-aaaaaa";
  const BASE = "https://r.divulga.app";

  function depsComWrapper(): PipelineDeps {
    const wrapper: WrapperPort = criarWrapperPort({
      db: prisma,
      segredoToken: SEGREDO,
      baseUrl: BASE,
    });
    return { shopee, db: prisma, now: clock, wrapper };
  }

  it("o post embute a URL /r/:batch/:grupo/:token, NÃO o link cru", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);

    const r = await processarLink(depsComWrapper(), {
      contaId: CONTA as ContaId,
      campanha,
      linkCru: linkValido(),
    });
    expect(r.gruposDisparados).toBe(1);

    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    expect(pedidos).toHaveLength(1);
    const post = pedidos[0]!.post as { texto: string };

    // o texto renderizado contém a URL /r/ do redirector (não o link cru).
    const reUrl = new RegExp(
      `https://r\\.divulga\\.app/r/${campanha.campanhaId}/${g1}/[0-9a-f]{32}`,
    );
    expect(post.texto).toMatch(reUrl);
    // e NÃO contém o link de produto cru reconstruído.
    expect(post.texto).not.toContain("https://shopee.com.br/product/123/456");
  });

  it("o redirect_wrapper aponta pro link REAL do produto (destino)", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);

    await processarLink(depsComWrapper(), {
      contaId: CONTA as ContaId,
      campanha,
      linkCru: linkValido(),
    });

    const wrappers = await withConta(CONTA, (tx) => tx.redirectWrapper.findMany({}));
    expect(wrappers).toHaveLength(1);
    const w = wrappers[0]!;
    expect(w.batchId).toBe(campanha.campanhaId); // batch_id = campanha
    expect(w.grupoId).toBe(g1);
    // destino = link genérico reconstruído do par canônico (link REAL do produto).
    expect(w.destino).toBe("https://shopee.com.br/product/123/456");
  });

  it("get-or-create: re-rodar no MESMO ciclo não cria 2º wrapper (1 por campanha×grupo)", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const deps2 = depsComWrapper();

    await processarLink(deps2, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() });
    // ciclo seguinte (libera a reserva) p/ re-disparar e re-tocar o wrapper.
    agora = new Date(agora.getTime() + campanha.cooldownDuracaoMs + 1);
    await processarLink(deps2, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() });

    const wrappers = await withConta(CONTA, (tx) => tx.redirectWrapper.findMany({}));
    expect(wrappers).toHaveLength(1); // UNIQUE (batch_id, grupo_id) — um só.
  });

  it("sem wrapper na deps (default) → post mantém o link cru (degradação graciosa)", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);

    // `deps` padrão NÃO tem wrapper → comportamento legado preservado.
    await processarLink(deps, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() });

    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    const post = pedidos[0]!.post as { texto: string };
    expect(post.texto).toContain("https://shopee.com.br/product/123/456");
    expect(post.texto).not.toContain("/r/");
    const wrappers = await withConta(CONTA, (tx) => tx.redirectWrapper.findMany({}));
    expect(wrappers).toHaveLength(0);
  });
});

describe("drenarOutbox (relay)", () => {
  it("deposita na fila e marca a outbox entregue; re-rodar é no-op", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    await processarLink(deps, { contaId: CONTA as ContaId, campanha, linkCru: linkValido() });

    const n1 = await drenarOutbox({ db: prisma, fila, now: clock }, CONTA);
    expect(n1).toBe(1);

    const outbox = await withConta(CONTA, (tx) => tx.outbox.findMany({}));
    expect(outbox.every((o) => o.entregueAFila)).toBe(true);

    // pedido visível/elegível na fila (depositado pelo relay).
    const pendentes = await withConta(CONTA, (tx) =>
      tx.pedido.findMany({ where: { estado: "pendente" } }),
    );
    expect(pendentes).toHaveLength(1);

    // re-rodar não re-entrega (nada pendente na outbox).
    const n2 = await drenarOutbox({ db: prisma, fila, now: clock }, CONTA);
    expect(n2).toBe(0);
  });
});

describe("dispararRapido (passagem-livre)", () => {
  it("grava pedido+outbox sem reserva e nasce elegível na fila", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const disparoId = randomUUID() as DisparoId;

    const r = await dispararRapido(deps, {
      contaId: CONTA as ContaId,
      disparoId,
      mensagem: "promo crua",
      grupos: [g1, g2],
    });
    expect(r.aceitos).toBe(2);

    // sem reserva de cooldown.
    const reservas = await withConta(CONTA, (tx) => tx.reservaCooldown.findMany({}));
    expect(reservas).toHaveLength(0);

    // relay → fila; pedido nasce elegivel (sem politica_disparo).
    await drenarOutbox({ db: prisma, fila, now: clock }, CONTA);
    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    expect(pedidos).toHaveLength(2);
    expect(pedidos.every((p) => p.subEstado === "elegivel")).toBe(true);

    // double-click do mesmo disparoId → no-op.
    const r2 = await dispararRapido(deps, {
      contaId: CONTA as ContaId,
      disparoId,
      mensagem: "promo crua",
      grupos: [g1, g2],
    });
    expect(r2.aceitos).toBe(0);
  });
});

describe("onInbound (ingestão)", () => {
  it("caminho feliz: dedup, pipeline e reação ✅; 2º chip é no-op", async () => {
    const grupoEntradaJid = "entrada@g.us";
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);

    const ingDeps = {
      ...deps,
      carregarCampanhaPorGrupoEntrada: async () => campanha,
    };
    const messageId = "wire-1";
    const msg = {
      contaId: CONTA as ContaId,
      grupoEntradaJid,
      messageId,
      key: { id: messageId },
      texto: `oferta ${linkValido()}`,
      chipId: "chip-1",
    };

    const r1 = await onInbound(ingDeps, msg);
    expect(r1.desfecho).toBe("processado");
    // NOVO MODELO: o status NASCE em-andamento (⌛) e fecha por agregação dos
    // terminais de envio — não no depósito. Com 1 grupo disparado, nada a fechar
    // ainda: reacao=null, status=em_andamento/ampulheta.
    expect(r1.reacao).toBeNull();

    const status = await withConta(CONTA, (tx) => tx.campanhaLinkStatus.findMany({}));
    expect(status).toHaveLength(1);
    expect(status[0]!.status).toBe("em_andamento");
    expect(status[0]!.reacaoAplicada).toBe("ampulheta");
    expect(status[0]!.gruposEsperados).toBe(1);
    expect(status[0]!.gruposTerminais).toBe(0);

    // 2º chip no mesmo grupo de entrada, mesma messageId → no-op (dedup durável).
    const r2 = await onInbound(ingDeps, { ...msg, chipId: "chip-2" });
    expect(r2.desfecho).toBe("ignorado_duplicado");
    const statusDepois = await withConta(CONTA, (tx) => tx.campanhaLinkStatus.findMany({}));
    expect(statusDepois).toHaveLength(1);
  });

  it("texto sem link → ignorado_sem_link (não cria status)", async () => {
    const ingDeps = { ...deps, carregarCampanhaPorGrupoEntrada: async () => null };
    const r = await onInbound(ingDeps, {
      contaId: CONTA as ContaId,
      grupoEntradaJid: "entrada@g.us",
      messageId: "wire-2",
      key: {},
      texto: "bom dia sem link",
      chipId: "chip-1",
    });
    expect(r.desfecho).toBe("ignorado_sem_link");
  });
});
