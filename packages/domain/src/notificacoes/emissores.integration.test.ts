// Integração: EMISSORES de notificação fiados nos módulos já prontos.
//
// Prova que os emissores ADITIVOS disparam pela PORTA (NotificacoesPort) nos pontos
// documentados, SEM tocar o retorno/lógica de cada módulo. A porta é um espião que
// grava as chamadas — não precisa do Postgres p/ os emissores puros (SessaoChip);
// o Reaper roda contra o banco real (como os demais testes de integração do chips),
// reusando o mesmo harness do despacho.
//
// Cobertura:
//  - chip cai (transitório)  → 1 emissão `chip_caiu`;
//  - chip reconecta (onOpen) → `chip_caiu` resolvido (auto-resolução do oposto);
//  - chip logout terminal    → `chip_deslogado`;
//  - reaper pós-envio        → `despacho_incerto` (entidade=grupo);
//  - reverter parcial        → `reverter_parcial` (entidade=lote) quando há item
//                              não-acionável.

import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { criarFila } from "@divulga/queue";
import type { ChipId, Fila, GrupoId, IdPedido } from "@divulga/queue";
import type {
  GroupsEvento,
  LoggedOutEvento,
  OpenEvento,
  Pedido,
  QrEvento,
} from "@divulga/contracts";

import { SessaoChip, type SessaoChipDeps } from "../chips/sessao.js";
import { DespachoStore } from "../chips/despacho.js";
import { Reaper } from "../chips/reaper.js";
import { reverter, type ReverterDeps } from "../controles/reverter.js";
import type { NotificacoesPort, NotificarEntrada, ResolverNotificacaoEntrada } from "./port.js";

// ── Porta-espiã ─────────────────────────────────────────────────────────────
interface RegistroPorta {
  emitidas: NotificarEntrada[];
  resolvidas: ResolverNotificacaoEntrada[];
}

function portaEspia(): { port: NotificacoesPort; reg: RegistroPorta } {
  const reg: RegistroPorta = { emitidas: [], resolvidas: [] };
  const port: NotificacoesPort = {
    async emitir(e) {
      reg.emitidas.push(e);
    },
    async resolver(e) {
      reg.resolvidas.push(e);
    },
  };
  return { port, reg };
}

// ── Transporte fake mínimo p/ dirigir a SessaoChip (sem DB) ─────────────────
interface FakeTransporte {
  t: SessaoChipDeps["transport"];
  dispararLoggedOut: (e: LoggedOutEvento) => void;
  dispararOpen: (e: OpenEvento) => void;
}

function fakeTransporte(): FakeTransporte {
  let cbLogged: ((e: LoggedOutEvento) => void) | null = null;
  let cbOpen: ((e: OpenEvento) => void) | null = null;
  const noop = () => () => {};
  const t = {
    onQr: (_cb: (e: QrEvento) => void) => () => {},
    onOpen: (cb: (e: OpenEvento) => void) => {
      cbOpen = cb;
      return () => {};
    },
    onLoggedOut: (cb: (e: LoggedOutEvento) => void) => {
      cbLogged = cb;
      return () => {};
    },
    onGroups: (_cb: (e: GroupsEvento) => void) => () => {},
    connect: async () => {},
    destroy: async () => {},
    // membros não exercidos pela sessão nestes testes:
    onInbound: noop,
    onReceipts: noop,
    send: async () => ({}) as never,
    react: async () => {},
    revoke: async () => {},
    logout: async () => {},
    etiqueta: "fake",
  } as unknown as SessaoChipDeps["transport"];
  return {
    t,
    dispararLoggedOut: (e) => cbLogged?.(e),
    dispararOpen: (e) => cbOpen?.(e),
  };
}

function sessaoDeps(
  fake: FakeTransporte,
  port: NotificacoesPort,
  chipId: string,
): SessaoChipDeps {
  return {
    transport: fake.t,
    persistirEstado: async () => {},
    reconciliarMembership: async () => {},
    publicarQr: () => {},
    descartarCredencial: async () => {},
    notificar: () => {},
    acordarConsumo: () => {},
    notif: port,
    chipId,
  };
}

// Flush de micro/macrotask: os handlers async (onOpen/onLoggedOut) têm 2+ awaits
// internos (setEstado→persistirEstado/descartarCredencial) antes do emit/resolve,
// então um setTimeout(0) garante que os efeitos pós-await já rodaram.
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("SessaoChip — emissores de notificação de chip (puro, sem DB)", () => {
  it("queda transitória emite chip_caiu; reconexão (onOpen) resolve", async () => {
    const fake = fakeTransporte();
    const { port, reg } = portaEspia();
    const chipId = randomUUID();
    const sessao = new SessaoChip(sessaoDeps(fake, port, chipId));
    await sessao.iniciar();

    // 1) número caiu (transitório) → alarme chip_caiu.
    fake.dispararLoggedOut({ classe: "transitorio" });
    await flush();
    expect(reg.emitidas.filter((e) => e.tipo === "chip_caiu")).toHaveLength(1);
    expect(reg.emitidas[0]!.entidadeRef).toBe(chipId);
    expect(reg.resolvidas).toHaveLength(0);

    // 2) reconectou → auto-resolução do chip_caiu (estado oposto).
    fake.dispararOpen({ telefone: "5511999999999" });
    await flush();
    expect(reg.resolvidas.filter((e) => e.tipo === "chip_caiu")).toHaveLength(1);
    expect(reg.resolvidas[0]!.entidadeRef).toBe(chipId);
  });

  it("logout terminal emite chip_deslogado (não chip_caiu)", async () => {
    const fake = fakeTransporte();
    const { port, reg } = portaEspia();
    const chipId = randomUUID();
    const sessao = new SessaoChip(sessaoDeps(fake, port, chipId));
    await sessao.iniciar();

    fake.dispararLoggedOut({ classe: "terminal" });
    await flush();

    const tipos = reg.emitidas.map((e) => e.tipo);
    expect(tipos).toContain("chip_deslogado");
    expect(tipos).not.toContain("chip_caiu");
  });
});

// ── Reaper + reverter contra o Postgres real (mesmo harness do despacho) ────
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

async function criarChipComSaldo(limite: number): Promise<ChipId> {
  const id = randomUUID();
  await withConta(CONTA, async (tx) => {
    await tx.chip.create({ data: { id, contaId: CONTA, label: "chip" } });
    await tx.saldoDiario.create({
      data: { chipId: id, dia: DIA, contaId: CONTA, consumido: 0, limiteEfetivo: limite },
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
    await tx.loteReverter.deleteMany({});
    await tx.despacho.deleteMany({});
    await tx.pedidoTombstone.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.leaseRaia.deleteMany({});
    await tx.saldoDiario.deleteMany({});
    await tx.grupo.deleteMany({});
    await tx.chip.deleteMany({});
  });
}

describe("emissores contra o banco real (reaper / reverter)", () => {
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

  it("reaper pós-envio emite despacho_incerto (entidade = grupo)", async () => {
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
    await withConta(CONTA, (tx) =>
      tx.$executeRaw`UPDATE pedido SET disponivel_em = ${new Date(agora.getTime() - 1000)}
        WHERE id_pedido = ${p.id_pedido}`,
    );

    const { port, reg } = portaEspia();
    const reaper = new Reaper({ db: prisma, fila, fusoConta: "UTC", notif: port, now: clock });
    const r = await reaper.tick(CONTA);

    // retorno INALTERADO: o pedido foi fechado incerto.
    expect(r.fechadosIncerto).toContain(p.id_pedido);
    // emissor ADITIVO: 1 notificação despacho_incerto p/ o grupo do pedido.
    const incertas = reg.emitidas.filter((e) => e.tipo === "despacho_incerto");
    expect(incertas).toHaveLength(1);
    expect(incertas[0]!.entidadeRef).toBe(g);
  });

  it("reverter com item não-acionável emite reverter_parcial (entidade = lote)", async () => {
    // Despacho enviado (ack) cujo número está indisponível → revoke "nao_acionavel".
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
    // ack recebido → o reverter tenta revogar; transporte indisponível = nao_acionavel.
    await withConta(CONTA, (tx) =>
      tx.despacho.update({
        where: { idPedido: p.id_pedido },
        data: { ackRecebido: true },
      }),
    );

    const { port, reg } = portaEspia();
    const deps: ReverterDeps = {
      db: prisma,
      fila: {
        async cancelar() {
          return { cancelados: [], ignorados: [] };
        },
      },
      transportePorChip: () => null, // número indisponível → nao_acionavel.
      jidDoGrupo: async () => `${g}@g.us`,
      notif: port,
      now: clock,
    };

    const res = await reverter(deps, CONTA, p.batch_id as string);

    // retorno INALTERADO: o item é nao_acionavel.
    expect(res.relatorio.some((i) => i.desfecho === "nao_acionavel")).toBe(true);
    // emissor ADITIVO: 1 reverter_parcial p/ o lote (batch_id).
    const parciais = reg.emitidas.filter((e) => e.tipo === "reverter_parcial");
    expect(parciais).toHaveLength(1);
    expect(parciais[0]!.entidadeRef).toBe(p.batch_id);
  });
});
