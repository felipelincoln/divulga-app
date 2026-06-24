// ADVERSARIAL QA — tenta QUEBRAR as garantias anti-ban contra o Postgres real +
// FakeTransport. NÃO testa o caminho feliz (já coberto em despacho.integration e
// runner.test); aqui só ATACAMOS os dois bug-doors que a auditoria fechou e os
// invariantes de saldo/cadência/messageId.
//
// Bug-door #1 (double-send/double-count): dois chips disputando a MESMA raia sob
// lease-expiry + failover; reentrância; o mesmo id_pedido NUNCA debita saldo 2x
// nem gera 2 despachos. Despachado fica PRESO ao número (failover só move
// não-despachado).
//
// Bug-door #2 (crash entre send e ack): morte PÓS-send_chamado → reaper fecha
// conservador (entregue/despacho_incerto), NUNCA reenvia por outro número; morte
// PRÉ-send → reabre failover com a MESMA reserva, sem duplicar. messageId é
// f(id_pedido) estável entre retentativas (dedup no wire).
//
// Roda contra o Postgres do docker (DATABASE_URL do env), como despacho.integration.

import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO, Prisma } from "@divulga/db";
import { criarFila } from "@divulga/queue";
import type { ChipId, Fila, GrupoId, IdPedido, Reserva } from "@divulga/queue";
import type { Jid, Pedido, SendContent } from "@divulga/contracts";
import { FakeTransport, criarEchoGuard, InMemoryOutboundStore } from "@divulga/transport";

import { DespachoStore } from "./despacho.js";
import { Reaper } from "./reaper.js";
import { ChipRunner } from "./runner.js";
import { Cadencia } from "./cadencia.js";
import { derivarMessageId } from "./message-id.js";
import { saldoRestante as lerSaldoRestante } from "./saldo.js";

const CONTA = CONTA_PADRAO;
let agora = new Date("2026-06-23T12:00:00.000Z");
const clock = () => agora;
const DIA = new Date("2026-06-23T00:00:00.000Z");

let fila: Fila;
let despachoStore: DespachoStore;

// ── fixtures ────────────────────────────────────────────────────────────────

async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta de teste adversarial" },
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

async function depositarPedido(grupo: GrupoId, idp = randomUUID()): Promise<Pedido> {
  const p = novoPedido(grupo, idp);
  await fila.depositar(p);
  return p;
}

async function expirarLeasePedido(idPedido: string): Promise<void> {
  await withConta(CONTA, (tx) =>
    tx.$executeRaw`UPDATE pedido SET disponivel_em = ${new Date(agora.getTime() - 1000)}
      WHERE id_pedido = ${idPedido}`,
  );
}

async function expirarLeaseRaia(grupo: string): Promise<void> {
  await withConta(CONTA, (tx) =>
    tx.$executeRaw`UPDATE lease_raia SET expira_em = ${new Date(agora.getTime() - 1000)}
      WHERE grupo_id = ${grupo}`,
  );
}

async function lerSaldo(chip: ChipId): Promise<{ consumido: number; limiteEfetivo: number }> {
  const s = await prisma.saldoDiario.findUnique({ where: { chipId_dia: { chipId: chip, dia: DIA } } });
  return { consumido: s?.consumido ?? -1, limiteEfetivo: s?.limiteEfetivo ?? -1 };
}

async function contarDespachos(idPedido: string): Promise<number> {
  return prisma.despacho.count({ where: { idPedido } });
}

const seam = (chip: ChipId) => (tx: Prisma.TransactionClient, r: Reserva) =>
  despachoStore.despacharNaTx(tx, r, chip, DIA, agora);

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

// ── FakeTransport helper (echo-guard durável em memória por chip) ────────────

function criarTransport(opts: {
  chip: ChipId;
  echoGuard?: ReturnType<typeof criarEchoGuard>;
  send_falha?: { erro: "NotConnected" | "NotParticipant" | "SendFailed"; quando?: "sempre" | "n_vezes"; n?: number };
}) {
  const echoGuard = opts.echoGuard ?? criarEchoGuard(new InMemoryOutboundStore());
  const enviados: { jid: Jid; messageId: string }[] = [];
  const t = new FakeTransport({
    authStore: { loadAuth: async () => null, saveAuth: async () => {} },
    config: { jitter_min_ms: 0, jitter_max_ms: 0 },
    leaseGuard: async () => true,
    chip_id: opts.chip as never,
    echoGuard,
    fakeConfig: {
      telefone: "+5511999",
      grupos: [],
      ...(opts.send_falha
        ? { send_falha: { erro: opts.send_falha.erro, quando: opts.send_falha.quando ?? "sempre", n: opts.send_falha.n } }
        : {}),
    },
  });
  // intercepta send p/ registrar o que foi pro wire (com o messageId real).
  const origSend = t.send.bind(t);
  t.send = async (jid: Jid, content: SendContent, messageId) => {
    const ack = await origSend(jid, content, messageId);
    enviados.push({ jid, messageId: messageId as string });
    return ack;
  };
  return { transport: t, enviados, echoGuard };
}

function montarRunner(opts: {
  chip: ChipId;
  grupo: GrupoId;
  transport: FakeTransport;
  cadencia?: Cadencia;
  saldoRestante?: () => Promise<number>;
  tetoRetentativas?: number;
}): ChipRunner {
  const cadencia =
    opts.cadencia ??
    (() => {
      const c = new Cadencia(() => 0);
      c.configurar(opts.chip, { janelaAtivaHoras: 24, limiteEfetivoDia: 200, jitterMinMs: 0, jitterMaxMs: 0 });
      return c;
    })();
  return new ChipRunner({
    chip: {
      id: opts.chip,
      contaId: CONTA,
      jidDoGrupo: (g) => `${g}@g.us` as Jid,
    },
    fila,
    transport: opts.transport as never,
    despachoStore,
    cadencia,
    raias: () => [opts.grupo],
    sessaoAberta: () => true,
    saldoRestante: opts.saldoRestante ?? (() => lerSaldoRestante({ db: prisma }, CONTA, opts.chip, DIA)),
    dia: () => DIA,
    leaseTtlMs: 30_000,
    leaseRaiaTtlMs: 120_000,
    tetoRetentativas: opts.tetoRetentativas,
    now: clock,
    sleep: async () => {},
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

// ═══════════════════════════════════════════════════════════════════════════
// ATAQUE 1 — DOUBLE-SEND / DOUBLE-COUNT
// ═══════════════════════════════════════════════════════════════════════════

describe("ATAQUE double-send: dois chips, mesma raia, mesmo pedido", () => {
  it("reservarProximo concorrente na MESMA raia: só UM ganha o pedido (lease de raia serializa)", async () => {
    const g = await criarGrupo();
    const chipA = await criarChipComSaldo(10);
    const chipB = await criarChipComSaldo(10);
    const p = await depositarPedido(g);

    // Dois chips puxam a MESMA raia ao mesmo tempo. O lease_raia (single-owner)
    // tem de garantir que só um deles consiga reservar+despachar.
    const [rA, rB] = await Promise.all([
      fila.reservarProximo({
        conta_id: CONTA as never, owner: chipA, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chipA),
      }),
      fila.reservarProximo({
        conta_id: CONTA as never, owner: chipB, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chipB),
      }),
    ]);

    const ganhadores = [rA, rB].filter((r) => r !== null);
    expect(ganhadores).toHaveLength(1);

    // EXATAMENTE 1 despacho, débito de EXATAMENTE 1 (não importa quem ganhou).
    expect(await contarDespachos(p.id_pedido)).toBe(1);
    const totalConsumido = (await lerSaldo(chipA)).consumido + (await lerSaldo(chipB)).consumido;
    expect(totalConsumido).toBe(1);
  });

  it("dois despachos atômicos do MESMO pedido (reentrância): ON CONFLICT segura o 2º (1 despacho, débito controlado)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);

    // 1ª reserva+despacho (commita).
    const r1 = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    expect(r1).not.toBeNull();
    expect(await contarDespachos(p.id_pedido)).toBe(1);
    expect((await lerSaldo(chip)).consumido).toBe(1);

    // Reentrância: roda o passo atômico de novo p/ o MESMO id_pedido. O INSERT
    // despacho dá ON CONFLICT DO NOTHING → NÃO cria 2º registro.
    await withConta(CONTA, async (tx) => {
      const out = await despachoStore.despacharNaTx(tx as never, r1 as Reserva, chip, DIA, agora);
      expect(out.abortar).toBeFalsy();
    });
    expect(await contarDespachos(p.id_pedido)).toBe(1);
  });

  it("BUG-PROBE: o débito de saldo NÃO está acoplado ao ON CONFLICT do despacho", async () => {
    // O débito (UPDATE saldo) roda ANTES do INSERT despacho na mesma TX. Se o
    // INSERT é no-op por conflito (despacho já existe), o débito ainda assim
    // aconteceu → double-COUNT mesmo sem double-INSERT. Este teste DOCUMENTA o
    // comportamento real do passo atômico chamado fora da fila.
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);
    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    const consumidoApos1 = (await lerSaldo(chip)).consumido;

    // chama o passo de novo (commit isolado) p/ o mesmo pedido.
    await withConta(CONTA, (tx) => despachoStore.despacharNaTx(tx as never, r as Reserva, chip, DIA, agora));
    const consumidoApos2 = (await lerSaldo(chip)).consumido;

    // Documenta: o débito incrementa a cada chamada do passo atômico, mesmo com o
    // INSERT virando no-op. A PROTEÇÃO real contra isso é que a fila SÓ chama o
    // seam UMA vez por reserva (o pedido vira em_lease antes do callback), e o
    // reaper só reabre não-despachado / estorna pré-envio. Ver ATAQUE failover.
    expect(consumidoApos1).toBe(1);
    expect(consumidoApos2).toBe(2);
  });

  it("saldo=1, DOIS pedidos, dois chips concorrentes: no máx 1 despacha (limite_efetivo não estoura)", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    // MESMO chip, saldo p/ apenas 1 envio no dia.
    const chip = await criarChipComSaldo(1);
    const p1 = await depositarPedido(g1);
    const p2 = await depositarPedido(g2);

    // Duas reservas concorrentes em raias diferentes (mesmo chip, mesmo saldo).
    const [r1, r2] = await Promise.all([
      fila.reservarProximo({ conta_id: CONTA as never, owner: chip, raias: [g1], lease_ttl_ms: 30_000, aoReservar: seam(chip) }),
      fila.reservarProximo({ conta_id: CONTA as never, owner: chip, raias: [g2], lease_ttl_ms: 30_000, aoReservar: seam(chip) }),
    ]);

    const ganhos = [r1, r2].filter((r) => r !== null).length;
    expect(ganhos).toBe(1); // só um cabe no saldo
    expect((await lerSaldo(chip)).consumido).toBe(1); // NUNCA 2
    // o despacho total entre p1/p2 é exatamente 1.
    expect((await contarDespachos(p1.id_pedido)) + (await contarDespachos(p2.id_pedido))).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATAQUE 2 — CRASH ENTRE SEND E ACK (bug-door #2)
// ═══════════════════════════════════════════════════════════════════════════

describe("ATAQUE crash pós-send_chamado (despacho_incerto)", () => {
  it("morte APÓS send (send_chamado=true, sem ack) → reaper fecha entregue, NÃO reenvia por outro número", async () => {
    const g = await criarGrupo();
    const chipA = await criarChipComSaldo(10);
    const chipB = await criarChipComSaldo(10);
    const p = await depositarPedido(g);

    // chipA reserva, despacha, marca send_chamado, toca o wire — e MORRE antes do ack.
    const { transport: tA, enviados: enviadosA } = criarTransport({ chip: chipA });
    await tA.connect();
    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chipA, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chipA),
    });
    await despachoStore.marcarSendChamado(CONTA, r!.id_pedido, agora);
    await tA.send(`${g}@g.us` as Jid, r!.pedido.post as SendContent, derivarMessageId(r!.id_pedido));
    // <<< CRASH aqui: sem marcarAckRecebido, sem fila.ack >>>
    expect(enviadosA).toHaveLength(1);

    // Lease expira; reaper roda.
    await expirarLeasePedido(p.id_pedido);
    const reaper = new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock });
    const res = await reaper.tick(CONTA);

    expect(res.fechadosIncerto).toContain(p.id_pedido);
    expect(res.reabertosFailover).not.toContain(p.id_pedido);
    expect(res.estornados).not.toContain(p.id_pedido);

    // pedido fechado entregue + tombstone → chipB NUNCA pode reservar de novo.
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.estado).toBe("entregue");
    expect(row?.terminalMotivo).toBe("despacho_incerto");

    // chipB tenta puxar a raia → NADA elegível (pedido já terminal). Sem 2º envio.
    const { transport: tB, enviados: enviadosB } = criarTransport({ chip: chipB });
    await tB.connect();
    await expirarLeaseRaia(g); // libera a raia p/ chipB poder adquirir
    const runnerB = montarRunner({ chip: chipB, grupo: g, transport: tB });
    await runnerB.tickConsumo(new AbortController().signal);
    expect(enviadosB).toHaveLength(0);
    // débito do chipA permanece (pós-envio não estorna); chipB não debitou.
    expect((await lerSaldo(chipA)).consumido).toBe(1);
    expect((await lerSaldo(chipB)).consumido).toBe(0);
  });

  it("retentativa TARDIA do mesmo número (depósito do tombstoned) é no-op — sem ressurreição", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);
    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    await despachoStore.marcarSendChamado(CONTA, r!.id_pedido, agora);
    await expirarLeasePedido(p.id_pedido);
    await new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock }).tick(CONTA);

    // Replay do depósito do MESMO id_pedido (relay at-least-once) → tombstoned.
    const dep = await fila.depositar(p);
    expect(dep.resultado).toBe("tombstoned");
    // continua exatamente 1 despacho.
    expect(await contarDespachos(p.id_pedido)).toBe(1);
  });
});

describe("ATAQUE crash pré-send (NotConnected síncrono) reabre com a MESMA reserva", () => {
  it("morte ANTES do wire (send_chamado revertido) → reaper estorna + reabre failover, sem duplicar débito", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);

    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    expect((await lerSaldo(chip)).consumido).toBe(1);

    // marca send_chamado e depois REVERTE (caso NotConnected pré-wire comprovado).
    await despachoStore.marcarSendChamado(CONTA, r!.id_pedido, agora);
    await despachoStore.reverterSendChamado(CONTA, r!.id_pedido, agora);

    // número morre. Lease expira. Reaper vê despachado SEM send_chamado → estorna.
    await expirarLeasePedido(p.id_pedido);
    const res = await new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock }).tick(CONTA);

    expect(res.estornados).toContain(p.id_pedido);
    // débito DEVOLVIDO (não duplica), despacho apagado, pedido reaberto elegível.
    expect((await lerSaldo(chip)).consumido).toBe(0);
    expect(await contarDespachos(p.id_pedido)).toBe(0);
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATAQUE 3 — FAILOVER move SÓ não-despachado; despachado fica PRESO ao número
// ═══════════════════════════════════════════════════════════════════════════

describe("ATAQUE failover: despachado fica preso ao número", () => {
  it("DOIS reapers concorrentes no MESMO pedido pré-envio: estorna UMA vez só (saldo não fica negativo)", async () => {
    // FOR UPDATE SKIP LOCKED no pedido + DELETE despacho na mesma TX → o 2º reaper
    // pula a linha travada; após commit, o despacho sumiu → não re-estorna.
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);
    await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    expect((await lerSaldo(chip)).consumido).toBe(1);
    await expirarLeasePedido(p.id_pedido);

    const reaper = new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock });
    const [r1, r2] = await Promise.all([reaper.tick(CONTA), reaper.tick(CONTA)]);

    // o estorno aparece em no máx 1 dos ticks.
    const estornos = [...r1.estornados, ...r2.estornados].filter((id) => id === p.id_pedido);
    expect(estornos.length).toBeLessThanOrEqual(1);
    // saldo volta EXATO a 0 — nunca -1.
    expect((await lerSaldo(chip)).consumido).toBe(0);
    expect((await lerSaldo(chip)).consumido).toBeGreaterThanOrEqual(0);
  });

  it("DOIS reapers concorrentes no MESMO pedido pós-envio: fecha UMA vez (1 tombstone, sem erro de PK)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);
    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    await despachoStore.marcarSendChamado(CONTA, r!.id_pedido, agora);
    await expirarLeasePedido(p.id_pedido);

    const reaper = new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock });
    // SKIP LOCKED garante que só um tick toca o pedido; o outro não vê erro de PK.
    const results = await Promise.allSettled([reaper.tick(CONTA), reaper.tick(CONTA)]);
    const rejeitados = results.filter((x) => x.status === "rejected");
    expect(rejeitados).toHaveLength(0); // nenhum crash por tombstone duplicado
    const ts = await prisma.pedidoTombstone.count({ where: { idPedido: p.id_pedido } });
    expect(ts).toBe(1);
  });

  it("pedido NÃO-despachado (reserva sem seam) → reaper reabre p/ failover", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);
    // reserva SEM despacho (número caiu antes de despachar).
    await fila.reservarProximo({ conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000 });
    await expirarLeasePedido(p.id_pedido);

    const res = await new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock }).tick(CONTA);
    expect(res.reabertosFailover).toContain(p.id_pedido);
    expect(res.fechadosIncerto).not.toContain(p.id_pedido);
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
  });

  it("pedido DESPACHADO pós-envio → reaper NUNCA reabre p/ outro número (mesmo com outro chip disponível)", async () => {
    const g = await criarGrupo();
    const chipA = await criarChipComSaldo(10);
    await criarChipComSaldo(10); // chipB existe e tem saldo — não importa.
    const p = await depositarPedido(g);
    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chipA, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chipA),
    });
    await despachoStore.marcarSendChamado(CONTA, r!.id_pedido, agora);
    await expirarLeasePedido(p.id_pedido);

    const res = await new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock }).tick(CONTA);
    // fechado conservador, NÃO reaberto.
    expect(res.fechadosIncerto).toContain(p.id_pedido);
    expect(res.reabertosFailover).not.toContain(p.id_pedido);

    // O despacho continua amarrado ao chipA (preso ao número).
    const d = await prisma.despacho.findUnique({ where: { idPedido: p.id_pedido } });
    expect(d?.chipId).toBe(chipA);
  });

  it("CICLO estorno→re-reserva: débito de saldo NÃO acumula (pré-envio estorna, re-reserva debita de novo, líquido = 1)", async () => {
    // Ataca o double-COUNT por lease-expiry+failover: pedido pré-envio expira,
    // reaper estorna (consumido volta), pedido reaberto, OUTRO número re-reserva.
    // O líquido tem de ser exatamente 1 despacho/1 débito — nunca 2.
    const g = await criarGrupo();
    const chipA = await criarChipComSaldo(10);
    const chipB = await criarChipComSaldo(10);
    const p = await depositarPedido(g);

    // chipA reserva+despacha (pré-envio: SEM send_chamado) e cai.
    await fila.reservarProximo({
      conta_id: CONTA as never, owner: chipA, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chipA),
    });
    expect((await lerSaldo(chipA)).consumido).toBe(1);
    await expirarLeasePedido(p.id_pedido);

    // reaper estorna o débito de A + apaga despacho + reabre.
    const res = await new Reaper({ db: prisma, fila, fusoConta: "UTC", now: clock }).tick(CONTA);
    expect(res.estornados).toContain(p.id_pedido);
    expect((await lerSaldo(chipA)).consumido).toBe(0); // devolvido

    // chipB assume a raia (failover) e re-reserva+despacha o MESMO pedido.
    await expirarLeaseRaia(g);
    const rB = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chipB, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chipB),
    });
    expect(rB).not.toBeNull();

    // LÍQUIDO: exatamente 1 despacho (agora do chipB), débito total = 1.
    expect(await contarDespachos(p.id_pedido)).toBe(1);
    const d = await prisma.despacho.findUnique({ where: { idPedido: p.id_pedido } });
    expect(d?.chipId).toBe(chipB);
    expect((await lerSaldo(chipA)).consumido + (await lerSaldo(chipB)).consumido).toBe(1);
  });

  it("reapStalePedidos da FILA reapresentaria TUDO (incl. despachado) — por isso o reaper do domínio NÃO o usa cego", async () => {
    // Este teste PROVA porque o reaper do domínio reimplementa a ramificação:
    // o primitivo cego da fila ressuscitaria um pedido despachado pós-envio.
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);
    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    await despachoStore.marcarSendChamado(CONTA, r!.id_pedido, agora);
    await expirarLeasePedido(p.id_pedido);

    // O primitivo CEGO da fila volta o pedido a elegivel (perigoso se usado direto).
    const reaberto = await fila.reapStalePedidos(CONTA as never);
    expect(reaberto).toContain(p.id_pedido as unknown as IdPedido);
    // Confirma o risco: ficou elegível de novo (o domínio NUNCA chama isto p/ chips).
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATAQUE 4 — SALDO: débito atômico, limite, reset diário
// ═══════════════════════════════════════════════════════════════════════════

describe("ATAQUE saldo: débito atômico nunca estoura o limite", () => {
  it("saldo já zerado → reserva aborta limpo (raia intacta, pedido segue elegível)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(1, 1); // lotado
    const p = await depositarPedido(g);

    const r = await fila.reservarProximo({
      conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 30_000, aoReservar: seam(chip),
    });
    expect(r).toBeNull();
    expect((await lerSaldo(chip)).consumido).toBe(1); // NÃO virou 2
    const row = await prisma.pedido.findUnique({ where: { idPedido: p.id_pedido } });
    expect(row?.subEstado).toBe("elegivel"); // rollback limpo
    expect(await contarDespachos(p.id_pedido)).toBe(0);
  });

  it("N pedidos > limite: consumido para EXATO no limite, nunca acima", async () => {
    const g = await criarGrupo();
    const LIM = 3;
    const chip = await criarChipComSaldo(LIM);
    // deposita 6 pedidos na raia.
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = await depositarPedido(g);
      ids.push(p.id_pedido);
    }

    // puxa em loop até a fila/saldo recusarem (avança o relógio p/ FIFO estável).
    let despachados = 0;
    for (let i = 0; i < 10; i++) {
      const r = await fila.reservarProximo({
        conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 1, aoReservar: seam(chip),
      });
      if (!r) break;
      despachados++;
      // fecha o pedido (ack) p/ liberar a raia ao próximo pull.
      await fila.ack(CONTA as never, { tipo: "ack", id_pedido: r.id_pedido, terminal: "entregue" });
      agora = new Date(agora.getTime() + 10); // avança p/ expirar visibilidade
    }

    expect(despachados).toBe(LIM);
    expect((await lerSaldo(chip)).consumido).toBe(LIM);
    expect((await lerSaldo(chip)).consumido).toBeLessThanOrEqual(LIM);
  });

  it("débito concorrente no limite-1: N reservas simultâneas, só 1 passa quando resta 1", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const g3 = await criarGrupo();
    const chip = await criarChipComSaldo(5, 4); // resta 1
    await depositarPedido(g1);
    await depositarPedido(g2);
    await depositarPedido(g3);

    const reservas = await Promise.all([
      fila.reservarProximo({ conta_id: CONTA as never, owner: chip, raias: [g1], lease_ttl_ms: 30_000, aoReservar: seam(chip) }),
      fila.reservarProximo({ conta_id: CONTA as never, owner: chip, raias: [g2], lease_ttl_ms: 30_000, aoReservar: seam(chip) }),
      fila.reservarProximo({ conta_id: CONTA as never, owner: chip, raias: [g3], lease_ttl_ms: 30_000, aoReservar: seam(chip) }),
    ]);

    expect(reservas.filter((r) => r !== null)).toHaveLength(1);
    expect((await lerSaldo(chip)).consumido).toBe(5); // exato no limite
  });

  it("reset diário: novo dia tem linha saldo_diario própria — o dia anterior não vaza", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(2);
    // consome o dia inteiro.
    for (let i = 0; i < 2; i++) {
      const p = await depositarPedido(g);
      const r = await fila.reservarProximo({
        conta_id: CONTA as never, owner: chip, raias: [g], lease_ttl_ms: 1, aoReservar: seam(chip),
      });
      expect(r).not.toBeNull();
      await fila.ack(CONTA as never, { tipo: "ack", id_pedido: p.id_pedido, terminal: "entregue" });
      agora = new Date(agora.getTime() + 10);
    }
    expect((await lerSaldo(chip)).consumido).toBe(2);

    // "novo dia": cria a linha do dia seguinte (chave dia distinta).
    const DIA2 = new Date("2026-06-24T00:00:00.000Z");
    await withConta(CONTA, (tx) =>
      tx.saldoDiario.create({ data: { chipId: chip, dia: DIA2, contaId: CONTA, consumido: 0, limiteEfetivo: 2 } }),
    );
    const restanteDia2 = await lerSaldoRestante({ db: prisma }, CONTA, chip, DIA2);
    expect(restanteDia2).toBe(2); // dia novo zerado, independente do anterior
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATAQUE 5 — CADÊNCIA: piso entre envios do mesmo chip
// ═══════════════════════════════════════════════════════════════════════════

describe("ATAQUE cadência: o piso entre envios é respeitado (não pode enviar dois seguidos)", () => {
  it("após um envio bem-sucedido, o runner NÃO reserva de novo antes do piso", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(100);
    await depositarPedido(g);
    await depositarPedido(g);

    const cadencia = new Cadencia(() => 0);
    // piso = ceil(24*3600/2)*1000 = 43_200_000ms entre envios.
    cadencia.configurar(chip, { janelaAtivaHoras: 24, limiteEfetivoDia: 2, jitterMinMs: 0, jitterMaxMs: 0 });

    const { transport, enviados } = criarTransport({ chip });
    await transport.connect();
    const runner = montarRunner({ chip, grupo: g, transport, cadencia });

    // 1º tick envia.
    await runner.tickConsumo(new AbortController().signal);
    expect(enviados).toHaveLength(1);
    const pisoEsperado = Math.ceil((24 * 3600) / 2) * 1000;
    expect(cadencia.esperaMs(chip, agora)).toBe(pisoEsperado);

    // 2º tick IMEDIATO (mesmo relógio): gate de cadência segura, NÃO envia.
    await runner.tickConsumo(new AbortController().signal);
    expect(enviados).toHaveLength(1); // ainda 1!

    // avança o relógio além do piso → agora envia o segundo.
    agora = new Date(agora.getTime() + pisoEsperado + 1);
    await runner.tickConsumo(new AbortController().signal);
    expect(enviados).toHaveLength(2);
  });

  it("o piso vale POR CHIP — um chip não herda a cadência de outro", async () => {
    const c = new Cadencia(() => 0);
    const chipA = "chip-A" as ChipId;
    const chipB = "chip-B" as ChipId;
    c.configurar(chipA, { janelaAtivaHoras: 24, limiteEfetivoDia: 1, jitterMinMs: 0, jitterMaxMs: 0 });
    c.configurar(chipB, { janelaAtivaHoras: 24, limiteEfetivoDia: 1, jitterMinMs: 0, jitterMaxMs: 0 });
    c.registrarEnvio(chipA, agora);
    // A está em cooldown; B nunca enviou → livre.
    expect(c.esperaMs(chipA, agora)).toBeGreaterThan(0);
    expect(c.esperaMs(chipB, agora)).toBeLessThanOrEqual(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ATAQUE 6 — messageId = f(id_pedido) estável (dedup no wire)
// ═══════════════════════════════════════════════════════════════════════════

describe("ATAQUE messageId determinístico (dedup no wire entre retentativas)", () => {
  it("retentativa do MESMO pedido no MESMO número reusa o MESMO messageId no wire", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);

    // SendFailed nas 2 primeiras vezes, sucesso na 3ª. O número retenta o MESMO
    // pedido (lease re-puxado). O messageId no wire tem de ser idêntico nas 3.
    const { transport, enviados } = criarTransport({ chip, send_falha: { erro: "SendFailed", quando: "n_vezes", n: 2 } });
    await transport.connect();
    const runner = montarRunner({ chip, grupo: g, transport, tetoRetentativas: 5 });

    const esperado = derivarMessageId(p.id_pedido);

    // tick 1: send falha (SendFailed) → wire não registrou envio bem-sucedido.
    await runner.tickConsumo(new AbortController().signal);
    // re-elegibiliza o pedido (lease expira, mesmo número retenta).
    await expirarLeasePedido(p.id_pedido);
    await withConta(CONTA, (tx) => tx.$executeRaw`UPDATE pedido SET sub_estado='elegivel', disponivel_em=NULL WHERE id_pedido=${p.id_pedido}`);
    await expirarLeaseRaia(g);

    // tick 2: SendFailed de novo.
    await runner.tickConsumo(new AbortController().signal);
    await expirarLeasePedido(p.id_pedido);
    await withConta(CONTA, (tx) => tx.$executeRaw`UPDATE pedido SET sub_estado='elegivel', disponivel_em=NULL WHERE id_pedido=${p.id_pedido}`);
    await expirarLeaseRaia(g);

    // tick 3: sucesso → o wire recebe o messageId determinístico.
    await runner.tickConsumo(new AbortController().signal);

    expect(enviados.length).toBeGreaterThanOrEqual(1);
    // TODOS os envios bem-sucedidos no wire carregam o messageId estável.
    for (const e of enviados) expect(e.messageId).toBe(esperado);
  });

  it("messageId é puramente f(id_pedido): independe do chip/grupo/tentativa", () => {
    const id = randomUUID() as IdPedido;
    const a = derivarMessageId(id);
    const b = derivarMessageId(id);
    expect(a).toBe(b);
    // ids diferentes → messageIds diferentes (sem colisão trivial).
    const outro = derivarMessageId(randomUUID() as IdPedido);
    expect(a).not.toBe(outro);
  });

  it("echo-guard durável FILTRA o eco fromMe do nosso próprio outbound (não reprocessa)", async () => {
    const g = await criarGrupo();
    const chip = await criarChipComSaldo(10);
    const p = await depositarPedido(g);
    const { transport, echoGuard } = criarTransport({ chip });
    await transport.connect();
    const runner = montarRunner({ chip, grupo: g, transport });
    await runner.tickConsumo(new AbortController().signal);

    const msgId = derivarMessageId(p.id_pedido);
    // o eco fromMe com NOSSO messageId é reconhecido e barrado.
    expect(await echoGuard.ehNosso(chip as never, msgId)).toBe(true);
    const passou = await transport.simularInbound(
      { group_jid: `${g}@g.us` as never, message_id: msgId as never, text: "oi", key: {} },
      { fromMe: true },
    );
    expect(passou).toBe(false); // eco do nosso outbound → descartado
  });
});
