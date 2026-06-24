// Integração: despacho ATÔMICO via seam aoReservar + reaper. DESIGN §2/§5.
//
// Roda contra o Postgres real do docker (DATABASE_URL do env), como os testes da
// fila. Cobre o caminho feliz do despacho (débito + INSERT despacho commitam com a
// reserva) e os três ramos do reaper (não-despachado / pré-envio / pós-envio).

import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { criarFila } from "@divulga/queue";
import type { ChipId, Fila, GrupoId, IdPedido } from "@divulga/queue";
import type { Pedido } from "@divulga/contracts";

import { DespachoStore } from "./despacho.js";
import { Reaper } from "./reaper.js";
import { derivarMessageId } from "./message-id.js";

const CONTA = CONTA_PADRAO;
let agora = new Date("2026-06-23T12:00:00.000Z");
const clock = () => agora;
const DIA = new Date("2026-06-23T00:00:00.000Z");

let fila: Fila;
let despachoStore: DespachoStore;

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

async function criarChipComSaldo(limite: number, consumido = 0): Promise<ChipId> {
  const id = randomUUID();
  await withConta(CONTA, async (tx) => {
    await tx.chip.create({ data: { id, contaId: CONTA, label: "chip" } });
    await tx.saldoDiario.create({
      data: { chipId: id, dia: DIA, contaId: CONTA, consumido, limiteEfetivo: limite },
    });
  });
  return id as ChipId;
}

function novoPedido(grupo: GrupoId, idp = randomUUID()): Pedido {
  return {
    id_pedido: idp as Pedido["id_pedido"],
    conta_id: CONTA as Pedido["conta_id"],
    grupo_id: grupo as unknown as Pedido["grupo_id"],
    origem: { tipo: "disparo_rapido", disparo_id: idp as never },
    batch_id: idp as Pedido["batch_id"],
    rate_key: `rk-${idp}` as Pedido["rate_key"],
    post: { tipo: "card", texto: "oi" },
  };
}

async function limpar(): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.despacho.deleteMany({});
    await tx.pedidoTombstone.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.leaseRaia.deleteMany({});
    await tx.saldoDiario.deleteMany({});
    await tx.chipGrupo.deleteMany({});
    await tx.grupo.deleteMany({});
    await tx.chip.deleteMany({});
  });
}

beforeAll(async () => {
  await garantirConta();
});
beforeEach(async () => {
  agora = new Date("2026-06-23T12:00:00.000Z");
  await limpar();
  fila = criarFila({ db: prisma, now: clock });
  despachoStore = new DespachoStore({ db: prisma });
});
afterEach(async () => {
  await limpar();
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe("despacho atômico via seam aoReservar", () => {
  it("caminho feliz: reserva → débito + INSERT despacho commitam juntos", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = novoPedido(g);
    await fila.depositar(p);

    const reserva = await fila.reservarProximo({
      conta_id: CONTA as never,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 30_000,
      aoReservar: (tx, r) => despachoStore.despacharNaTx(tx, r, chip, DIA, agora),
    });

    expect(reserva).not.toBeNull();
    // saldo debitado.
    const saldo = await prisma.saldoDiario.findUnique({
      where: { chipId_dia: { chipId: chip, dia: DIA } },
    });
    expect(saldo?.consumido).toBe(1);
    // despacho gravado com messageId determinístico.
    const d = await prisma.despacho.findUnique({ where: { idPedido: p.id_pedido } });
    expect(d?.messageId).toBe(derivarMessageId(p.id_pedido as unknown as IdPedido));
    expect(d?.sendChamado).toBe(false);
  });

  it("saldo zerou na corrida → rollback limpo (reserva null, raia intacta)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(1, 1); // já lotado
    const p = novoPedido(g);
    await fila.depositar(p);

    const reserva = await fila.reservarProximo({
      conta_id: CONTA as never,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 30_000,
      aoReservar: (tx, r) => despachoStore.despacharNaTx(tx, r, chip, DIA, agora),
    });

    expect(reserva).toBeNull();
    // pedido NÃO ficou em_lease (rollback) → segue elegivel.
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
    // nenhum despacho gravado.
    const d = await prisma.despacho.findUnique({ where: { idPedido: p.id_pedido } });
    expect(d).toBeNull();
  });

  it("INSERT despacho é idempotente por id_pedido (ON CONFLICT DO NOTHING)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = novoPedido(g);
    // O despacho tem FK p/ pedido — o pedido PRECISA existir antes do INSERT.
    await fila.depositar(p);

    // grava um despacho manualmente, depois roda o passo de novo na TX.
    await withConta(CONTA, async (tx) => {
      const r = {
        pedido: p,
        id_pedido: p.id_pedido as unknown as IdPedido,
        grupo_id: g,
        lease_id: "x",
        lease_expira_em: agora,
      };
      await despachoStore.despacharNaTx(tx as never, r as never, chip, DIA, agora);
      const out = await despachoStore.despacharNaTx(tx as never, r as never, chip, DIA, agora);
      expect(out.abortar).toBeFalsy();
    });
    const count = await prisma.despacho.count({ where: { idPedido: p.id_pedido } });
    expect(count).toBe(1);
  });
});

describe("reaper — ramifica por send_chamado", () => {
  async function expirarLease(idPedido: string): Promise<void> {
    await withConta(CONTA, (tx) =>
      tx.$executeRaw`UPDATE pedido SET disponivel_em = ${new Date(agora.getTime() - 1000)}
        WHERE id_pedido = ${idPedido}`,
    );
  }

  it("NÃO-despachado expirado → volta elegivel (failover)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = novoPedido(g);
    await fila.depositar(p);
    // reserva SEM despacho (lease de pedido).
    await fila.reservarProximo({ conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000 });
    await expirarLease(p.id_pedido);

    const reaper = new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock });
    const r = await reaper.tick(CONTA);
    expect(r.reabertosFailover).toContain(p.id_pedido);
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
  });

  it("despachado PRÉ-envio expirado → estorna débito + apaga despacho + reabre", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = novoPedido(g);
    await fila.depositar(p);
    await fila.reservarProximo({
      conta_id: CONTA as never,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 30_000,
      aoReservar: (tx, res) => despachoStore.despacharNaTx(tx, res, chip, DIA, agora),
    });
    await expirarLease(p.id_pedido);

    const reaper = new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock });
    const r = await reaper.tick(CONTA);
    expect(r.estornados).toContain(p.id_pedido);
    // débito estornado.
    const saldo = await prisma.saldoDiario.findUnique({ where: { chipId_dia: { chipId: chip, dia: DIA } } });
    expect(saldo?.consumido).toBe(0);
    // despacho apagado, pedido reaberto.
    expect(await prisma.despacho.findUnique({ where: { idPedido: p.id_pedido } })).toBeNull();
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
  });

  it("despachado PÓS-envio expirado → fecha entregue conservador (despacho_incerto)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = novoPedido(g);
    await fila.depositar(p);
    await fila.reservarProximo({
      conta_id: CONTA as never,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 30_000,
      aoReservar: (tx, res) => despachoStore.despacharNaTx(tx, res, chip, DIA, agora),
    });
    await despachoStore.marcarSendChamado(CONTA, p.id_pedido as unknown as IdPedido, agora);
    await expirarLease(p.id_pedido);

    const reaper = new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock });
    const r = await reaper.tick(CONTA);
    expect(r.fechadosIncerto).toContain(p.id_pedido);
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.estado).toBe("entregue");
    expect(row?.terminalMotivo).toBe("despacho_incerto");
    // tombstone gravado (retentativa tardia vira no-op).
    const ts = await prisma.pedidoTombstone.findUnique({ where: { idPedido: p.id_pedido } });
    expect(ts?.estadoFinal).toBe("entregue");
    // débito NÃO estornado (pós-envio mantém o saldo de pé).
    const saldo = await prisma.saldoDiario.findUnique({ where: { chipId_dia: { chipId: chip, dia: DIA } } });
    expect(saldo?.consumido).toBe(1);
  });
});
