// Testes de integração da FILA — rodam contra o Postgres/Redis reais do docker.
// Cobrem: depósito idempotente, tombstone bloqueia re-depósito, exclusividade de
// raia (2 consumidores não pegam a mesma raia), FIFO-entre-elegíveis, delay via
// disponivel_em, ack remove, nack terminal sinaliza, cancelamento + feedback.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@divulga/db";
import type { FeedbackTerminal } from "@divulga/contracts";

import { criarFila } from "./fila.js";
import type { ChipId, Fila } from "./types.js";
import {
  CONTA,
  criarChip,
  criarGrupo,
  garantirConta,
  limpar,
  novoPedido,
} from "./test-helpers.js";

// Relógio injetável p/ controlar gating/lease/disponivel_em deterministicamente.
let agora = new Date("2026-06-23T12:00:00.000Z");
const clock = () => agora;
function avancar(ms: number): void {
  agora = new Date(agora.getTime() + ms);
}

let fila: Fila;

beforeAll(async () => {
  await garantirConta();
});

beforeEach(async () => {
  agora = new Date("2026-06-23T12:00:00.000Z"); // segunda-feira, meio-dia UTC
  await limpar();
  fila = criarFila({ db: prisma, now: clock });
});

afterEach(async () => {
  await limpar();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("depositar — idempotência + tombstone + gating", () => {
  it("deposita um pedido novo como elegivel (disparo rápido = passagem-livre)", async () => {
    const g = await criarGrupo();
    const p = novoPedido(g);
    const r = await fila.depositar(p);
    expect(r.resultado).toBe("depositado");

    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.estado).toBe("pendente");
    expect(row?.subEstado).toBe("elegivel");
  });

  it("é idempotente: mesmo id_pedido não duplica (replay → duplicado)", async () => {
    const g = await criarGrupo();
    const p = novoPedido(g);
    const r1 = await fila.depositar(p);
    const r2 = await fila.depositar(p);
    expect(r1.resultado).toBe("depositado");
    expect(r2.resultado).toBe("duplicado");

    const count = await prisma.pedido.count({ where: { idPedido: p.id_pedido } });
    expect(count).toBe(1);
  });

  it("tombstone bloqueia re-depósito de cancelado (não ressuscita)", async () => {
    const g = await criarGrupo();
    const p = novoPedido(g);
    await fila.depositar(p);
    await fila.cancelar(CONTA, { tipo: "id_pedido", id_pedido: p.id_pedido });

    // Replay do relay após cancelamento: deve virar no-op tombstoned.
    const r = await fila.depositar(p);
    expect(r.resultado).toBe("tombstoned");

    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.estado).toBe("nao_entregue"); // continua terminal, não reaberto
  });

  it("com política fora da janela nasce aguardando_janela com disponivel_em futuro", async () => {
    const g = await criarGrupo();
    // Janela 20:00–23:00 só hoje (segunda, dow=1); agora são 12:00 → fechada.
    const p = novoPedido(g, {
      politica_disparo: {
        janela: { inicio: "20:00", fim: "23:00" },
        dias_semana: [2],
        intervalo_seg: 60,
      },
    });
    const r = await fila.depositar(p);
    expect(r.resultado).toBe("depositado");

    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("aguardando_janela");
    expect(row?.disponivelEm?.toISOString()).toBe("2026-06-23T20:00:00.000Z");
  });

  it("com política dentro da janela nasce elegivel", async () => {
    const g = await criarGrupo();
    const p = novoPedido(g, {
      politica_disparo: {
        janela: { inicio: "08:00", fim: "23:00" },
        dias_semana: [2],
        intervalo_seg: 0,
      },
    });
    await fila.depositar(p);
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
  });
});

describe("reservarProximo — pull, exclusividade de raia, FIFO, delay", () => {
  it("FIFO-entre-elegíveis: serve o de menor depositado_em primeiro", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;

    const p1 = novoPedido(g, { texto: "primeiro" });
    await fila.depositar(p1);
    avancar(1000); // p2 deposita depois → depositado_em maior
    const p2 = novoPedido(g, { texto: "segundo" });
    await fila.depositar(p2);

    const r1 = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(r1?.id_pedido).toBe(p1.id_pedido);
    const r2 = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(r2?.id_pedido).toBe(p2.id_pedido);
  });

  it("expõe raias_detidas (grupo+epoch) usável pelo heartbeat (renovarLeaseRaia)", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    await fila.depositar(novoPedido(g));

    const r = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
      lease_raia_ttl_ms: 60_000,
    });
    expect(r).not.toBeNull();
    // o pull devolve a raia detida com o epoch do lease_raia adquirido.
    expect(r!.raias_detidas).toEqual([{ grupo: g, epoch: expect.any(Number) }]);
    const { epoch } = r!.raias_detidas[0]!;
    // o epoch devolvido é o que o heartbeat precisa p/ renovar (sem isso a raia
    // expira com o socket vivo = split-brain sob o piso de cadência).
    const renovou = await fila.renovarLeaseRaia(CONTA, g, chip, epoch, 60_000);
    expect(renovou).toBe(true);
  });

  it("exclusividade de raia: 2 consumidores NÃO pegam a mesma raia", async () => {
    const g = await criarGrupo();
    const chipA = (await criarChip("A")) as unknown as ChipId;
    const chipB = (await criarChip("B")) as unknown as ChipId;

    await fila.depositar(novoPedido(g));
    await fila.depositar(novoPedido(g));

    // chipA adquire o lease da raia e puxa.
    const ra = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chipA,
      raias: [g],
      lease_ttl_ms: 60_000,
      lease_raia_ttl_ms: 60_000,
    });
    expect(ra).not.toBeNull();

    // chipB tenta a MESMA raia: o lease vivo é de chipA → não serve nada.
    const rb = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chipB,
      raias: [g],
      lease_ttl_ms: 60_000,
      lease_raia_ttl_ms: 60_000,
    });
    expect(rb).toBeNull();
  });

  it("o pedido em lease fica invisível a um segundo pull do mesmo owner", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    await fila.depositar(novoPedido(g));

    const r1 = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(r1).not.toBeNull();
    // só havia 1 pedido; agora está em_lease → próximo pull não acha nada.
    const r2 = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(r2).toBeNull();
  });

  it("delay/disponivel_em respeitado: aguardando_janela não é puxado antes da hora", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    const p = novoPedido(g, {
      politica_disparo: {
        janela: { inicio: "20:00", fim: "23:00" },
        dias_semana: [2],
        intervalo_seg: 0,
      },
    });
    await fila.depositar(p);

    // Antes da janela: não é elegível, pull não acha (gating não rodou ainda).
    const antes = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(antes).toBeNull();

    // Avança para dentro da janela e roda o tick de gating → vira elegivel.
    avancar(8 * 60 * 60 * 1000); // 12:00 → 20:00
    const promovidos = await fila.tickGating(CONTA);
    expect(promovidos).toContain(p.id_pedido);

    const depois = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(depois?.id_pedido).toBe(p.id_pedido);
  });

  it("disparo NÃO fura campanha: FIFO global entre elegíveis pela depositado_em", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;

    // campanha já elegível depositada primeiro
    const campanha = novoPedido(g);
    campanha.origem = { tipo: "campanha", campanha_id: campanha.batch_id as never };
    await fila.depositar(campanha);
    avancar(1000);
    // disparo rápido depois — nasce elegível mas com depositado_em MAIOR
    const disparo = novoPedido(g);
    await fila.depositar(disparo);

    const r = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(r?.id_pedido).toBe(campanha.id_pedido); // a campanha (mais antiga) sai antes
  });

  it("retorna null quando o owner não cobre nenhuma raia com pedido", async () => {
    const g = await criarGrupo();
    const outra = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    await fila.depositar(novoPedido(g));
    // o chip só cobre `outra` (vazia) → nada a servir.
    const r = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [outra],
      lease_ttl_ms: 60_000,
    });
    expect(r).toBeNull();
  });
});

describe("ack / nack — terminal + tombstone + feedback", () => {
  it("ack remove o pedido da fila (vira entregue + tombstone) e sinaliza feedback", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    const p = novoPedido(g);
    await fila.depositar(p);

    const eventos: FeedbackTerminal[] = [];
    fila.onTerminal((f) => eventos.push(f));

    const r = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(r).not.toBeNull();

    await fila.ack(CONTA, { tipo: "ack", id_pedido: p.id_pedido, terminal: "entregue" });

    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.estado).toBe("entregue");
    const ts = await prisma.pedidoTombstone.findUnique({
      where: { idPedido: p.id_pedido },
    });
    expect(ts?.estadoFinal).toBe("entregue");

    expect(eventos).toHaveLength(1);
    expect(eventos[0]?.estado).toBe("entregue");
    expect(eventos[0]?.causa).toBe("ack_consumidor");

    // pull seguinte não acha mais o pedido entregue.
    const r2 = await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    expect(r2).toBeNull();
  });

  it("nack terminal sinaliza nao_entregue com motivo + tombstone", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    const p = novoPedido(g);
    await fila.depositar(p);

    const eventos: FeedbackTerminal[] = [];
    fila.onTerminal((f) => eventos.push(f));

    await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });
    await fila.nack(CONTA, {
      tipo: "nack",
      id_pedido: p.id_pedido,
      terminal: "nao_entregue",
      motivo: "NotParticipant",
    });

    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.estado).toBe("nao_entregue");
    expect(row?.terminalMotivo).toBe("NotParticipant");

    expect(eventos).toHaveLength(1);
    expect(eventos[0]?.causa).toBe("nack_consumidor");
    expect(eventos[0]?.motivo).toBe("NotParticipant");

    const ts = await prisma.pedidoTombstone.findUnique({
      where: { idPedido: p.id_pedido },
    });
    expect(ts?.estadoFinal).toBe("nao_entregue");
  });

  it("ack é idempotente: segundo ack não re-emite feedback", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    const p = novoPedido(g);
    await fila.depositar(p);
    await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });

    const eventos: FeedbackTerminal[] = [];
    fila.onTerminal((f) => eventos.push(f));
    await fila.ack(CONTA, { tipo: "ack", id_pedido: p.id_pedido, terminal: "entregue" });
    await fila.ack(CONTA, { tipo: "ack", id_pedido: p.id_pedido, terminal: "entregue" });
    expect(eventos).toHaveLength(1);
  });
});

describe("cancelar — CAS pendente, lote por batch_id, corrida vs. consumo", () => {
  it("cancela pendente por id_pedido e emite feedback cancelado", async () => {
    const g = await criarGrupo();
    const p = novoPedido(g);
    await fila.depositar(p);

    const eventos: FeedbackTerminal[] = [];
    fila.onTerminal((f) => eventos.push(f));

    const r = await fila.cancelar(CONTA, { tipo: "id_pedido", id_pedido: p.id_pedido });
    expect(r.cancelados).toContain(p.id_pedido);
    expect(r.ignorados).toHaveLength(0);
    expect(eventos[0]?.causa).toBe("cancelado");
    expect(eventos[0]?.estado).toBe("nao_entregue");
  });

  it("cancela em lote por batch_id (todos os pendentes do batch)", async () => {
    const g = await criarGrupo();
    const batch = "batch-comum";
    const a = novoPedido(g, { batch_id: batch });
    const b = novoPedido(g, { batch_id: batch });
    await fila.depositar(a);
    await fila.depositar(b);

    const r = await fila.cancelar(CONTA, { tipo: "batch_id", batch_id: batch as never });
    expect(r.cancelados.sort()).toEqual([a.id_pedido, b.id_pedido].sort());
  });

  it("corrida cancel vs. consumo: pedido em lease vai para ignorados", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    const p = novoPedido(g);
    await fila.depositar(p);

    // consumidor pega o lease antes do cancel.
    await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 60_000,
    });

    const r = await fila.cancelar(CONTA, { tipo: "id_pedido", id_pedido: p.id_pedido });
    expect(r.cancelados).toHaveLength(0);
    expect(r.ignorados).toContain(p.id_pedido);

    // decisão fica com o consumidor: o ack ainda fecha como entregue.
    await fila.ack(CONTA, { tipo: "ack", id_pedido: p.id_pedido, terminal: "entregue" });
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.estado).toBe("entregue");
  });
});

describe("lease de raia — heartbeat / epoch / reaper / reapresentação", () => {
  it("renovarLeaseRaia estende só com o epoch certo; epoch errado falha", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    const lease = await fila.adquirirLeaseRaia(CONTA, g, chip, 60_000);
    expect(lease).not.toBeNull();

    const ok = await fila.renovarLeaseRaia(CONTA, g, chip, lease!.epoch, 60_000);
    expect(ok).toBe(true);
    const errado = await fila.renovarLeaseRaia(CONTA, g, chip, lease!.epoch + 99, 60_000);
    expect(errado).toBe(false);
  });

  it("outro chip não rouba lease vivo, mas adquire o expirado (epoch++)", async () => {
    const g = await criarGrupo();
    const a = (await criarChip("A")) as unknown as ChipId;
    const b = (await criarChip("B")) as unknown as ChipId;

    const leaseA = await fila.adquirirLeaseRaia(CONTA, g, a, 30_000);
    expect(leaseA).not.toBeNull();

    // B tenta enquanto vivo → null.
    const roubo = await fila.adquirirLeaseRaia(CONTA, g, b, 30_000);
    expect(roubo).toBeNull();

    // expira o lease de A; B adquire e o epoch sobe (anti-ABA).
    avancar(31_000);
    const leaseB = await fila.adquirirLeaseRaia(CONTA, g, b, 30_000);
    expect(leaseB).not.toBeNull();
    expect(leaseB!.owner).toBe(b);
    expect(leaseB!.epoch).toBeGreaterThan(leaseA!.epoch);
  });

  it("reapStaleLeases lista raias com lease expirado", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    await fila.adquirirLeaseRaia(CONTA, g, chip, 10_000);
    expect(await fila.reapStaleLeases(CONTA)).not.toContain(g);
    avancar(11_000);
    expect(await fila.reapStaleLeases(CONTA)).toContain(g);
  });

  it("reapStalePedidos reapresenta pedido cujo lease expirou (em_lease → elegivel)", async () => {
    const g = await criarGrupo();
    const chip = (await criarChip()) as unknown as ChipId;
    const p = novoPedido(g);
    await fila.depositar(p);
    await fila.reservarProximo({
      conta_id: CONTA,
      owner: chip,
      raias: [g],
      lease_ttl_ms: 5_000,
    });

    avancar(6_000); // lease do pedido expira sem ack/nack
    const reapresentados = await fila.reapStalePedidos(CONTA);
    expect(reapresentados).toContain(p.id_pedido);

    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
    expect(row?.estado).toBe("pendente"); // lease expirado NÃO é terminal
  });
});

describe("tickGating — espaçamento global por rate_key", () => {
  it("promove no máximo um pedido por rate_key por tick", async () => {
    const g1 = await criarGrupo("r1");
    const g2 = await criarGrupo("r2");
    const rk = "rate-comum";
    // dois pedidos da MESMA rate_key, em raias diferentes, ambos aguardando_janela.
    const pol = {
      janela: { inicio: "20:00", fim: "23:00" } as const,
      dias_semana: [2],
      intervalo_seg: 60,
    };
    const a = novoPedido(g1, { rate_key: rk, politica_disparo: pol });
    const b = novoPedido(g2, { rate_key: rk, politica_disparo: pol });
    await fila.depositar(a);
    await fila.depositar(b);

    avancar(8 * 60 * 60 * 1000); // entra na janela
    const promovidos = await fila.tickGating(CONTA);
    // espaçamento global: só UM da rate_key vira elegível neste tick.
    const dessaChave = promovidos.filter(
      (id) => id === a.id_pedido || id === b.id_pedido,
    );
    expect(dessaChave).toHaveLength(1);
  });
});
