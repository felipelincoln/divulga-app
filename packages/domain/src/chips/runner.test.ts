// ChipRunner — ordem canônica do caminho feliz + caminhos de falha. DESIGN §1/§4.
//
// Sem DB: fila e DespachoStore são fakes em memória; o Transport é o FakeTransport
// real (@divulga/transport). Verifica a ORDEM: send_chamado ANTES do send;
// ack após SendAck; cadência registrada; e os ramos NotConnected/NotParticipant.

import { describe, expect, it, vi } from "vitest";

import type { Jid, Pedido } from "@divulga/contracts";
import type { ChipId, Fila, GrupoId, Reserva } from "@divulga/queue";
import { FakeTransport, criarEchoGuard, InMemoryOutboundStore } from "@divulga/transport";

import { Cadencia } from "./cadencia.js";
import { ChipRunner } from "./runner.js";

const CHIP = "chip-1" as ChipId;
const GRUPO = "grupo-1" as GrupoId;
const CONTA = "conta-1";

function reservaFake(idPedido: string): Reserva {
  const pedido = {
    id_pedido: idPedido as Pedido["id_pedido"],
    conta_id: CONTA as Pedido["conta_id"],
    grupo_id: GRUPO as Pedido["grupo_id"],
    origem: { tipo: "disparo_rapido", disparo_id: "b1" as never },
    batch_id: "b1" as Pedido["batch_id"],
    rate_key: "rk1" as Pedido["rate_key"],
    post: { tipo: "card", texto: "oi" },
  } satisfies Pedido;
  return {
    pedido,
    id_pedido: pedido.id_pedido,
    grupo_id: pedido.grupo_id,
    lease_id: "lease-1",
    lease_expira_em: new Date(Date.now() + 30_000),
    raias_detidas: [{ grupo: pedido.grupo_id, epoch: 0 }],
  };
}

/** Rastreia a ordem das operações observáveis. */
function montar(opts: {
  reservas: Array<Reserva | null>;
}) {
  const ordem: string[] = [];
  let i = 0;

  const fila: Pick<Fila, "reservarProximo" | "ack" | "nack"> = {
    async reservarProximo(req) {
      ordem.push("reservarProximo");
      const r = opts.reservas[i++] ?? null;
      // simula o seam: roda o callback de despacho como a fila faria.
      if (r && req.aoReservar) {
        const res = await req.aoReservar({} as never, r);
        if (res && "abortar" in res && res.abortar) return null;
      }
      return r;
    },
    async ack(_c, a) {
      ordem.push(`ack:${a.id_pedido}`);
    },
    async nack(_c, n) {
      ordem.push(`nack:${n.motivo}`);
    },
  };

  const despachoStore = {
    despacharNaTx: vi.fn(async () => {
      ordem.push("despacharNaTx");
      return {};
    }),
    marcarSendChamado: vi.fn(async () => {
      ordem.push("send_chamado");
    }),
    reverterSendChamado: vi.fn(async () => {
      ordem.push("reverter_send_chamado");
    }),
    marcarAckRecebido: vi.fn(async () => {
      ordem.push("ack_recebido");
    }),
  };

  const cadencia = new Cadencia(() => 0);
  cadencia.configurar(CHIP, {
    janelaAtivaHoras: 24,
    limiteEfetivoDia: 200,
    jitterMinMs: 0,
    jitterMaxMs: 0,
  });

  return { ordem, fila, despachoStore, cadencia };
}

function fakeTransport(send_falha?: { erro: "NotConnected" | "NotParticipant" | "SendFailed" }) {
  const echoGuard = criarEchoGuard(new InMemoryOutboundStore());
  const t = new FakeTransport({
    authStore: { loadAuth: async () => null, saveAuth: async () => {} },
    config: { jitter_min_ms: 0, jitter_max_ms: 0 },
    leaseGuard: async () => true,
    // ponte de brand (queue ChipId ↔ contracts ChipId; mesmo string em runtime).
    chip_id: CHIP as never,
    echoGuard,
    fakeConfig: {
      telefone: "+5511999",
      grupos: [],
      ...(send_falha ? { send_falha: { erro: send_falha.erro, quando: "sempre" as const } } : {}),
    },
  });
  return t;
}

async function rodarUmTick(deps: {
  fila: any;
  despachoStore: any;
  cadencia: Cadencia;
  transport: FakeTransport;
}) {
  const runner = new ChipRunner({
    chip: { id: CHIP, contaId: CONTA, jidDoGrupo: () => "grupo-1@g.us" as Jid },
    fila: deps.fila as Fila,
    transport: deps.transport as never,
    despachoStore: deps.despachoStore as never,
    cadencia: deps.cadencia,
    raias: () => [GRUPO],
    sessaoAberta: () => true,
    saldoRestante: async () => 200,
    dia: () => new Date("2026-06-23T00:00:00.000Z"),
    leaseTtlMs: 30_000,
    leaseRaiaTtlMs: 120_000,
  });
  const ac = new AbortController();
  await runner.tickConsumo(ac.signal);
}

describe("ChipRunner — caminho feliz", () => {
  it("ordem: reserva+despacho → send_chamado → send → ack_recebido → ack", async () => {
    const { ordem, fila, despachoStore, cadencia } = montar({ reservas: [reservaFake("p1")] });
    const transport = fakeTransport();
    await transport.connect();
    await rodarUmTick({ fila, despachoStore, cadencia, transport });

    expect(ordem).toEqual([
      "reservarProximo",
      "despacharNaTx",
      "send_chamado",
      "ack_recebido",
      "ack:p1",
    ]);
    // send_chamado vem ANTES de qualquer marca de ack (barreira pré-envio).
    expect(ordem.indexOf("send_chamado")).toBeLessThan(ordem.indexOf("ack_recebido"));
  });

  it("registra a cadência após o envio (piso passa a valer)", async () => {
    const { fila, despachoStore, cadencia } = montar({ reservas: [reservaFake("p1")] });
    const transport = fakeTransport();
    await transport.connect();
    const now = new Date("2026-06-23T12:00:00.000Z");
    const runner = new ChipRunner({
      chip: { id: CHIP, contaId: CONTA, jidDoGrupo: () => "g@g.us" as Jid },
      fila: fila as Fila,
      transport: transport as never,
      despachoStore: despachoStore as never,
      cadencia,
      raias: () => [GRUPO],
      sessaoAberta: () => true,
      saldoRestante: async () => 200,
      dia: () => new Date("2026-06-23T00:00:00.000Z"),
      leaseTtlMs: 30_000,
      leaseRaiaTtlMs: 120_000,
      now: () => now,
    });
    await runner.tickConsumo(new AbortController().signal);
    expect(cadencia.esperaMs(CHIP, now)).toBeGreaterThan(0); // piso agendado
  });
});

describe("ChipRunner — gates", () => {
  it("gate de sessão: sessão fechada → nem reserva", async () => {
    const { ordem, fila, despachoStore, cadencia } = montar({ reservas: [reservaFake("p1")] });
    const transport = fakeTransport();
    const runner = new ChipRunner({
      chip: { id: CHIP, contaId: CONTA, jidDoGrupo: () => "g@g.us" as Jid },
      fila: fila as Fila,
      transport: transport as never,
      despachoStore: despachoStore as never,
      cadencia,
      raias: () => [GRUPO],
      sessaoAberta: () => false,
      saldoRestante: async () => 200,
      dia: () => new Date(),
      leaseTtlMs: 30_000,
      leaseRaiaTtlMs: 120_000,
      sleep: async () => {},
    });
    await runner.tickConsumo(new AbortController().signal);
    expect(ordem).toEqual([]);
  });

  it("gate de saldo: saldo 0 → não reserva", async () => {
    const { ordem, fila, despachoStore, cadencia } = montar({ reservas: [reservaFake("p1")] });
    const transport = fakeTransport();
    await transport.connect();
    const runner = new ChipRunner({
      chip: { id: CHIP, contaId: CONTA, jidDoGrupo: () => "g@g.us" as Jid },
      fila: fila as Fila,
      transport: transport as never,
      despachoStore: despachoStore as never,
      cadencia,
      raias: () => [GRUPO],
      sessaoAberta: () => true,
      saldoRestante: async () => 0,
      dia: () => new Date(),
      leaseTtlMs: 30_000,
      leaseRaiaTtlMs: 120_000,
      sleep: async () => {},
    });
    await runner.tickConsumo(new AbortController().signal);
    expect(ordem).toEqual([]);
  });
});

describe("ChipRunner — caminhos de falha do send", () => {
  it("NotConnected síncrono → reverte send_chamado, sem ack/nack", async () => {
    const { ordem, fila, despachoStore, cadencia } = montar({ reservas: [reservaFake("p1")] });
    const transport = fakeTransport({ erro: "NotConnected" });
    await transport.connect();
    await rodarUmTick({ fila, despachoStore, cadencia, transport });
    expect(ordem).toContain("send_chamado");
    expect(ordem).toContain("reverter_send_chamado");
    expect(ordem.some((o) => o.startsWith("ack:"))).toBe(false);
    expect(ordem.some((o) => o.startsWith("nack:"))).toBe(false);
  });

  it("NotParticipant → nack terminal nao_participante", async () => {
    const { ordem, fila, despachoStore, cadencia } = montar({ reservas: [reservaFake("p1")] });
    const transport = fakeTransport({ erro: "NotParticipant" });
    await transport.connect();
    await rodarUmTick({ fila, despachoStore, cadencia, transport });
    expect(ordem).toContain("nack:nao_participante");
  });
});
