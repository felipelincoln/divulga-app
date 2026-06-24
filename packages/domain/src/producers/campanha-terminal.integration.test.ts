// Integração — FECHAMENTO TERMINAL da CAMPANHA (§1 link-status, §2 reserva,
// §4 cobertura) + §3 recibos. Roda contra o Postgres real (DATABASE_URL).
//
// Prova as invariantes que o DESIGN exige:
//  §1 link-status: NASCE em_andamento (não fecha no depósito); fecha ✅ só após
//     TODOS entregarem; ⚠️ parcial; ❌ nenhum.
//  §2 reserva_cooldown: tentativa → definitiva (entregue) | liberada (não-entregue).
//  §4 grupo_descoberto: pedido elegível em grupo sem cobertura → aguardando_cobertura
//     (+ decremento do esperado destrava o fechamento do link).
//  §3 recibo_leitura: persistido idempotente por (conta×message×lid) em onReceipts.

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import type { GrupoId } from "@divulga/queue";

import {
  contabilizarTerminalCampanha,
  resolverReservaTerminal,
} from "./campanha-terminal.js";
import { semearContagemLinkStatus } from "./link-status.js";
import { varrerCobertura } from "../chips/cobertura.js";
import { persistirRecibos } from "./recibos.js";
import type { ProcessarLinkResultado } from "./tipos.js";

const CONTA = CONTA_PADRAO;
const T0 = new Date("2026-06-24T12:00:00.000Z");
const clock = () => T0;
const CICLO = 7n;

async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta terminal" },
  });
}

async function criarGrupo(): Promise<GrupoId> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.grupo.create({ data: { id, contaId: CONTA, jid: `${id}@g.us`, subject: "raia" } }),
  );
  return id as GrupoId;
}

async function criarProduto(): Promise<string> {
  const p = await prisma.produtoCanonico.create({
    data: { shopId: BigInt(Math.floor(Math.random() * 1e9)), itemId: BigInt(Math.floor(Math.random() * 1e9)) },
    select: { id: true },
  });
  return p.id;
}

async function criarCampanha(): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.campanha.create({ data: { id, contaId: CONTA, nome: "camp", diasSemana: [] } }),
  );
  return id;
}

/** Linha de link-status nascida `recebido`/ampulheta (como abrirLinkStatus faz). */
async function abrirStatus(campanhaId: string): Promise<string> {
  const row = await withConta(CONTA, (tx) =>
    tx.campanhaLinkStatus.create({
      data: {
        contaId: CONTA,
        campanhaId,
        messageId: `m-${randomUUID()}`,
        key: {},
        linkCru: "https://shopee.com.br/product/1/2",
        status: "recebido",
        reacaoAplicada: "ampulheta",
        criadoEm: T0,
      },
      select: { id: true },
    }),
  );
  return row.id;
}

/** Pedido de campanha + reserva tentativa (como o pipeline grava). */
async function seedPedidoReserva(args: {
  campanhaId: string;
  produtoCanonicoId: string;
  grupoId: string;
  subEstado?: "elegivel" | "em_lease" | "aguardando_janela";
}): Promise<string> {
  const idPedido = `ped-${randomUUID()}`;
  await withConta(CONTA, async (tx) => {
    await tx.pedido.create({
      data: {
        idPedido,
        contaId: CONTA,
        grupoId: args.grupoId,
        origem: "campanha",
        batchId: args.campanhaId,
        rateKey: args.grupoId,
        post: { tipo: "texto", texto: "x" },
        estado: "pendente",
        subEstado: args.subEstado ?? "elegivel",
        depositadoEm: T0,
        criadoEm: T0,
      },
    });
    await tx.reservaCooldown.create({
      data: {
        contaId: CONTA,
        produtoCanonicoId: args.produtoCanonicoId,
        grupoId: args.grupoId,
        cicloCooldown: CICLO,
        forcadoSeq: "",
        idPedido,
        estado: "tentativa",
        criadoEm: T0,
        atualizadoEm: T0,
      },
    });
  });
  return idPedido;
}

async function statusDe(linkStatusId: string) {
  return withConta(CONTA, (tx) =>
    tx.campanhaLinkStatus.findUnique({ where: { id: linkStatusId } }),
  );
}
async function reservaDe(idPedido: string) {
  return withConta(CONTA, (tx) =>
    tx.reservaCooldown.findFirst({ where: { idPedido } }),
  );
}

async function limpar(): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.reservaCooldown.deleteMany({});
    await tx.reciboLeitura.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.campanhaLinkStatus.deleteMany({});
    await tx.atribuicaoGrupo.deleteMany({});
    await tx.chip.deleteMany({});
    await tx.campanha.deleteMany({});
    await tx.grupo.deleteMany({});
  });
  await prisma.produtoCanonico.deleteMany({});
}

beforeAll(garantirConta);
beforeEach(limpar);
afterAll(limpar);

const deps = { db: prisma, now: clock };
const semear = (r: Partial<ProcessarLinkResultado>): ProcessarLinkResultado => ({
  desfecho: "resolvido",
  gruposEsperados: 0,
  gruposDisparados: 0,
  gruposEmCooldown: 0,
  jaProcessado: false,
  ...r,
});

// ───────────────────────────────────────────────────────────────────────────
// §1 — STATUS: nasce em-andamento; fecha por agregação no terminal.
// ───────────────────────────────────────────────────────────────────────────
describe("§1 link-status nasce em_andamento e fecha por agregação", () => {
  it("✅ só após TODOS entregarem (2/2) — NÃO fecha no depósito", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const linkStatusId = await abrirStatus(campanhaId);

    // semeia contagem (2 grupos disparados) → em_andamento, NÃO terminal.
    const reacaoSemeio = await semearContagemLinkStatus(
      deps,
      linkStatusId,
      CONTA,
      semear({ gruposEsperados: 2, gruposDisparados: 2, produtoCanonicoId: produto }),
      CICLO,
    );
    expect(reacaoSemeio).toBeNull(); // nada a fechar no depósito.
    let st = await statusDe(linkStatusId);
    expect(st!.status).toBe("em_andamento");
    expect(st!.reacaoAplicada).toBe("ampulheta");
    expect(st!.gruposEsperados).toBe(2);

    // 1º terminal entregue → ainda ⌛ (falta 1).
    const t1 = await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: true,
    });
    expect(t1.fechou).toBeNull();
    st = await statusDe(linkStatusId);
    expect(st!.status).toBe("em_andamento");
    expect(st!.gruposTerminais).toBe(1);
    expect(st!.gruposEntregues).toBe(1);

    // 2º terminal entregue → fecha ✅ concluido.
    const t2 = await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: true,
    });
    expect(t2.fechou).toBe("check");
    st = await statusDe(linkStatusId);
    expect(st!.status).toBe("concluido");
    expect(st!.reacaoAplicada).toBe("check");
  });

  it("⚠️ parcial — parte entregou, parte não (1 de 2)", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const linkStatusId = await abrirStatus(campanhaId);
    await semearContagemLinkStatus(deps, linkStatusId, CONTA,
      semear({ gruposEsperados: 2, gruposDisparados: 2, produtoCanonicoId: produto }), CICLO);

    await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: true,
    });
    const t2 = await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: false,
    });
    expect(t2.fechou).toBe("warn");
    const st = await statusDe(linkStatusId);
    expect(st!.status).toBe("parcial");
    expect(st!.reacaoAplicada).toBe("warn");
  });

  it("❌ nenhum entregou (2 terminais não-entregues)", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const linkStatusId = await abrirStatus(campanhaId);
    await semearContagemLinkStatus(deps, linkStatusId, CONTA,
      semear({ gruposEsperados: 2, gruposDisparados: 2, produtoCanonicoId: produto }), CICLO);

    await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: false,
    });
    const t2 = await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: false,
    });
    expect(t2.fechou).toBe("x");
    const st = await statusDe(linkStatusId);
    expect(st!.status).toBe("nao_disparou");
    expect(st!.reacaoAplicada).toBe("x");
  });

  it("monotônico/idempotente: terminal extra após fechado NÃO regride nem reconta", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const linkStatusId = await abrirStatus(campanhaId);
    await semearContagemLinkStatus(deps, linkStatusId, CONTA,
      semear({ gruposEsperados: 1, gruposDisparados: 1, produtoCanonicoId: produto }), CICLO);

    const t1 = await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: true,
    });
    expect(t1.fechou).toBe("check");
    // replay/terminal duplicado → linha não está mais em_andamento → no-op.
    const t2 = await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: false,
    });
    expect(t2.fechou).toBeNull();
    const st = await statusDe(linkStatusId);
    expect(st!.status).toBe("concluido"); // não regrediu.
    expect(st!.gruposTerminais).toBe(1);
  });

  it("borda de fechamento imediato: 0 grupos disparados → fecha já no semeio (❌)", async () => {
    const campanhaId = await criarCampanha();
    const linkStatusId = await abrirStatus(campanhaId);
    const reacao = await semearContagemLinkStatus(
      deps, linkStatusId, CONTA,
      semear({ desfecho: "link_invalido", gruposEsperados: 0, gruposDisparados: 0 }), null,
    );
    expect(reacao).toBe("x");
    const st = await statusDe(linkStatusId);
    expect(st!.status).toBe("nao_disparou");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// §2 — RESERVA: tentativa → definitiva | liberada.
// ───────────────────────────────────────────────────────────────────────────
describe("§2 reserva_cooldown ciclo terminal", () => {
  it("entregue → definitiva", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const g = await criarGrupo();
    const idPedido = await seedPedidoReserva({ campanhaId, produtoCanonicoId: produto, grupoId: g });

    await resolverReservaTerminal(deps, { contaId: CONTA, idPedido, entregue: true });
    const r = await reservaDe(idPedido);
    expect(r!.estado).toBe("definitiva");
  });

  it("não-entregue → liberada", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const g = await criarGrupo();
    const idPedido = await seedPedidoReserva({ campanhaId, produtoCanonicoId: produto, grupoId: g });

    await resolverReservaTerminal(deps, { contaId: CONTA, idPedido, entregue: false });
    const r = await reservaDe(idPedido);
    expect(r!.estado).toBe("liberada");
  });

  it("CAS idempotente: replay não regride uma definitiva", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const g = await criarGrupo();
    const idPedido = await seedPedidoReserva({ campanhaId, produtoCanonicoId: produto, grupoId: g });

    await resolverReservaTerminal(deps, { contaId: CONTA, idPedido, entregue: true });
    // replay como não-entregue NÃO deve virar liberada (já saiu de tentativa).
    await resolverReservaTerminal(deps, { contaId: CONTA, idPedido, entregue: false });
    const r = await reservaDe(idPedido);
    expect(r!.estado).toBe("definitiva");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// §4 — COBERTURA: pedido elegível sem chip → aguardando_cobertura + destrava link.
// ───────────────────────────────────────────────────────────────────────────
describe("§4 varrerCobertura marca aguardando_cobertura", () => {
  it("pedido campanha elegível em grupo SEM cobertura → aguardando_cobertura", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const g = await criarGrupo(); // sem atribuicao_grupo → sem chip preferido.
    const idPedido = await seedPedidoReserva({
      campanhaId, produtoCanonicoId: produto, grupoId: g, subEstado: "elegivel",
    });

    const descobertos = await varrerCobertura(deps, CONTA);
    expect(descobertos.map((d) => d.grupoId)).toContain(g);

    const p = await withConta(CONTA, (tx) => tx.pedido.findUnique({ where: { idPedido } }));
    expect(p!.subEstado).toBe("aguardando_cobertura");

    // o gate de grupo_descoberto agora passa (sub_estado='aguardando_cobertura').
    const existe = await withConta(CONTA, (tx) => tx.$queryRaw<{ existe: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM pedido WHERE conta_id=${CONTA} AND grupo_id=${g}
        AND estado='pendente' AND sub_estado='aguardando_cobertura') AS existe`);
    expect(existe[0]!.existe).toBe(true);
  });

  it("grupo COM cobertura (chip preferido) → NÃO marca", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const g = await criarGrupo();
    // cria atribuicao com chip preferido → coberto.
    const chipId = randomUUID();
    await withConta(CONTA, async (tx) => {
      await tx.chip.create({ data: { id: chipId, contaId: CONTA, label: "c" } });
      await tx.atribuicaoGrupo.create({ data: { grupoId: g, chipPreferidoId: chipId } });
    });
    const idPedido = await seedPedidoReserva({
      campanhaId, produtoCanonicoId: produto, grupoId: g, subEstado: "elegivel",
    });

    const descobertos = await varrerCobertura(deps, CONTA);
    expect(descobertos).toHaveLength(0);
    const p = await withConta(CONTA, (tx) => tx.pedido.findUnique({ where: { idPedido } }));
    expect(p!.subEstado).toBe("elegivel");
  });

  it("destrava o link-status: decrementa esperado e fecha ⚠️ sem esperar o órfão", async () => {
    const campanhaId = await criarCampanha();
    const produto = await criarProduto();
    const gOk = await criarGrupo();
    const gOrfao = await criarGrupo(); // sem cobertura.
    const linkStatusId = await abrirStatus(campanhaId);
    // 2 esperados; um já entregou, o outro vai cair em aguardando_cobertura.
    await semearContagemLinkStatus(deps, linkStatusId, CONTA,
      semear({ gruposEsperados: 2, gruposDisparados: 2, produtoCanonicoId: produto }), CICLO);
    // pedido do grupo órfão (elegível, sem cobertura).
    await seedPedidoReserva({ campanhaId, produtoCanonicoId: produto, grupoId: gOrfao, subEstado: "elegivel" });
    // 1 terminal entregue do grupo coberto.
    await contabilizarTerminalCampanha(deps, {
      contaId: CONTA, campanhaId, produtoCanonicoId: produto, ciclo: CICLO, entregue: true,
    });
    let st = await statusDe(linkStatusId);
    expect(st!.status).toBe("em_andamento"); // ainda ⌛ (esperava 2).
    void gOk;

    // varredor: marca o órfão + decrementa esperado p/ 1 → terminais(1)===esperados(1)
    // → fecha. 1 entregue de 1 esperado → ✅ concluido.
    await varrerCobertura(deps, CONTA);
    st = await statusDe(linkStatusId);
    expect(st!.gruposEsperados).toBe(1);
    expect(st!.status).toBe("concluido");
    expect(st!.reacaoAplicada).toBe("check");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// §3 — RECIBOS: persistência idempotente em onReceipts.
// ───────────────────────────────────────────────────────────────────────────
describe("§3 persistirRecibos (onReceipts → recibo_leitura)", () => {
  it("persiste delivered e depois read no MESMO registro (COALESCE)", async () => {
    const mid = `wire-${randomUUID()}`;
    const lid = "lid-abc";
    await persistirRecibos(deps, CONTA, [{ message_id: mid as never, user_jid: lid, delivered_at: T0 }]);
    const t1 = new Date(T0.getTime() + 1000);
    await persistirRecibos(deps, CONTA, [{ message_id: mid as never, user_jid: lid, read_at: t1 }]);

    const rows = await withConta(CONTA, (tx) =>
      tx.reciboLeitura.findMany({ where: { messageId: mid } }),
    );
    expect(rows).toHaveLength(1); // idempotente por (conta×message×lid).
    expect(rows[0]!.deliveredAt).not.toBeNull(); // delivered preservado.
    expect(rows[0]!.readAt).not.toBeNull();      // read somado.
  });

  it("participantes distintos → linhas distintas; lote vazio = no-op", async () => {
    const mid = `wire-${randomUUID()}`;
    await persistirRecibos(deps, CONTA, [
      { message_id: mid as never, user_jid: "lid-1", delivered_at: T0 },
      { message_id: mid as never, user_jid: "lid-2", delivered_at: T0 },
    ]);
    await persistirRecibos(deps, CONTA, []); // no-op.
    const rows = await withConta(CONTA, (tx) =>
      tx.reciboLeitura.findMany({ where: { messageId: mid } }),
    );
    expect(rows).toHaveLength(2);
  });
});
