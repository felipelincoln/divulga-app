// E2E de RUNTIME — prova o pipeline ponta-a-ponta com fake/fake contra o
// Postgres real (DATABASE_URL), como os testes de integração de @divulga/domain.
//
// Orquestra (NÃO reimplementa) as peças de @divulga/*:
//   (a) "conecta" um chip fake  → SessaoChip chega a `aberto` (onOpen) e os
//       grupos são reconciliados (onGroups → discovery → atribuição → raias);
//   (b) cria um disparo rápido  → pedidos + outbox (dispararRapido);
//   (c) roda o relay            → pedidos na fila;
//   (d) roda o chip runner      → reserva + despacho atômico + fake send + ack;
//   (e) ASSERTA: despacho gravado, saldo debitado, pedido terminal/entregue, e o
//       status N/M exposto pela borda (PublicadorSse.disparoTerminal).
//
// O `iniciarChip` é usado DIRETO (a fiação real): ele liga sessão+transporte+
// runner+heartbeat e publica na borda. Para um e2e determinístico cobrimos UM
// grupo (1 pedido), de modo que o runner despacha no PRIMEIRO tick (piso de
// cadência só atrasa o 2º envio) e a suíte não espera o piso (~7 min) entre
// grupos. O loop de fundo do runner faz o trabalho; nós apenas damos poll no DB
// + na borda até a terminalização.

// keyProviderFromEnv() é chamado eagerly por iniciarOrquestracao/iniciarChip
// (via o AuthStore). O FakeTransport nunca carrega/salva auth, mas a chave é
// exigida no boot — garante um valor antes de qualquer import que a leia.
process.env.KMS_KEYS ??= '{"k1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}';

import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { keyProviderFromEnv } from "@divulga/crypto";
import { criarFila } from "@divulga/queue";
import type { ChipId, Fila, GrupoId } from "@divulga/queue";
import type { DisparoId } from "@divulga/contracts";
import type { FakeConfig } from "@divulga/transport";
import { dispararRapido, drenarOutbox } from "@divulga/domain";

import {
  iniciarChip,
  iniciarFeedbackDisparo,
  type PublicadorSse,
  type RunnerHandle,
} from "./index.js";

const CONTA = CONTA_PADRAO;
const FUSO = "America/Sao_Paulo";

let fila: Fila;
let handle: RunnerHandle | undefined;
let ac: AbortController;
const keys = keyProviderFromEnv();

// ── Captura da borda de runtime (o que a UI receberia via SSE) ───────────────
interface EventoSessao {
  evento: "qr" | "open" | "logged_out" | "estacionado";
  dados: unknown;
}
interface EventoDisparo {
  disparoId: string;
  grupoId: string;
  status: "entregue" | "nao_entregue";
}
let eventosSessao: EventoSessao[];
let eventosSaldo: Array<{ restante: number }>;
let eventosDisparo: EventoDisparo[];

function criarPublicadorCaptura(): PublicadorSse {
  return {
    sessao: (_chipId, evento, dados) => eventosSessao.push({ evento, dados }),
    saldo: (_chipId, restante) => eventosSaldo.push({ restante }),
    disparoTerminal: (disparoId, grupoId, status) =>
      eventosDisparo.push({ disparoId, grupoId, status }),
  };
}

// ── Fixtures ─────────────────────────────────────────────────────────────────
async function garantirConta(): Promise<void> {
  await prisma.conta.upsert({
    where: { id: CONTA },
    update: {},
    create: { id: CONTA, nome: "Conta e2e" },
  });
}

/** fakeConfig com UM grupo → 1 pedido (despacho no 1º tick, sem esperar o piso). */
function fakeConfigUmGrupo(jid: string): FakeConfig {
  return {
    telefone: "5511999990000",
    qr_antes_de_abrir: true,
    grupos: [{ jid: jid as never, subject: "Grupo e2e" }],
  };
}

async function poll(
  cond: () => Promise<boolean>,
  { timeoutMs = 20_000, intervalMs = 100 } = {},
): Promise<void> {
  const fim = Date.now() + timeoutMs;
  while (Date.now() < fim) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("poll: condição não satisfeita no tempo limite");
}

async function limpar(): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.despacho.deleteMany({});
    await tx.pedidoTombstone.deleteMany({});
    await tx.outbox.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.disparoGrupo.deleteMany({});
    await tx.disparo.deleteMany({});
    await tx.leaseRaia.deleteMany({});
    await tx.saldoDiario.deleteMany({});
    await tx.atribuicaoGrupo.deleteMany({});
    await tx.chipGrupo.deleteMany({});
    await tx.chipAuth.deleteMany({});
    await tx.grupo.deleteMany({});
    await tx.chip.deleteMany({});
  });
}

beforeAll(async () => {
  await garantirConta();
});
beforeEach(async () => {
  await limpar();
  eventosSessao = [];
  eventosSaldo = [];
  eventosDisparo = [];
  ac = new AbortController();
  // UMA Fila p/ todos (onTerminal in-memory por instância): o ack do runner e o
  // feedback do disparo TÊM de compartilhar a mesma instância.
  fila = criarFila({ db: prisma });
});
afterEach(async () => {
  ac.abort();
  handle?.parar();
  handle = undefined;
  // dá um tick p/ o loop de fundo do runner observar o abort antes da limpeza.
  await new Promise((r) => setTimeout(r, 50));
  await limpar();
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe("runtime e2e — connect → disparo → relay → runner → ack", () => {
  it("pareia o chip fake, dispara, drena e despacha ponta-a-ponta", async () => {
    // ── chip ativo (o supervisor subiria por estado=ativo; aqui chamamos
    //    iniciarChip direto p/ controlar o fakeConfig de 1 grupo). ──
    const chipId = randomUUID() as ChipId;
    const jid = `grp-${randomUUID()}@g.us`;
    await withConta(CONTA, (tx) =>
      tx.chip.create({ data: { id: chipId, contaId: CONTA, label: "chip e2e" } }),
    );

    const publicador = criarPublicadorCaptura();
    // feedback de disparo: registra onTerminal ANTES do envio (singleton).
    const offFeedback = iniciarFeedbackDisparo({ contaId: CONTA, publicador, fila });

    // (a) CONECTA — iniciarChip → sessao.iniciar() → connect() → onQr → onOpen →
    //     onGroups (discovery → atribuição → raias). O loop de fundo já roda.
    handle = await iniciarChip({
      contaId: CONTA,
      chipId,
      fusoConta: FUSO,
      keys,
      sinal: ac.signal,
      fila,
      publicador,
      fakeConfig: fakeConfigUmGrupo(jid),
      kind: "fake",
    });

    // SessaoChip chegou a `aberto` (via onOpen). O onOpen é async (persiste o
    // estado antes de acordar o consumo), então a publicação "open" na borda
    // chega num tick posterior ao retorno de iniciarChip — poll até ela.
    expect(handle.sessao.operavel()).toBe(true);
    await poll(async () => eventosSessao.some((e) => e.evento === "open"));
    expect(eventosSessao.map((e) => e.evento)).toEqual(["qr", "open"]);
    await poll(async () => {
      const c = await prisma.chip.findUnique({ where: { id: chipId } });
      return c?.estadoSessao === "aberto";
    });
    const chipDb = await prisma.chip.findUnique({ where: { id: chipId } });
    expect(chipDb?.estadoSessao).toBe("aberto");
    expect(chipDb?.telefone).toBe("5511999990000");

    // grupos reconciliados (discovery) + chip virou raia do grupo descoberto.
    const grupo = await prisma.grupo.findUnique({
      where: { contaId_jid: { contaId: CONTA, jid } },
    });
    expect(grupo).not.toBeNull();
    const grupoId = grupo!.id as GrupoId;
    await poll(async () => {
      const g = await prisma.grupo.findUnique({ where: { id: grupoId } });
      return g?.chipPreferidoId === chipId;
    });

    // (b) DISPARO RÁPIDO → pedidos + outbox.
    const disparoId = randomUUID() as DisparoId;
    const { aceitos } = await dispararRapido(
      { db: prisma, shopee: undefined as never },
      {
        contaId: CONTA as never,
        disparoId,
        mensagem: "promo e2e",
        grupos: [grupoId],
      },
    );
    expect(aceitos).toBe(1);
    const outboxAntes = await prisma.outbox.count({ where: { contaId: CONTA } });
    expect(outboxAntes).toBe(1);

    // (c) RELAY — drena outbox → fila (pedido fica elegivel).
    const entregues = await drenarOutbox({ db: prisma, fila }, CONTA);
    expect(entregues).toBe(1);
    const outboxDepois = await prisma.outbox.findFirst({ where: { contaId: CONTA } });
    expect(outboxDepois?.entregueAFila).toBe(true);

    // (d) RUNNER — o loop de fundo reserva + despacha atômico + fake send + ack.
    //     Poll até o pedido terminalizar entregue.
    await poll(async () => {
      const p = await prisma.pedido.findFirst({ where: { batchId: disparoId as string } });
      return p?.estado === "entregue";
    });

    // (e) ASSERÇÕES finais.
    const pedido = await prisma.pedido.findFirst({
      where: { batchId: disparoId as string },
    });
    expect(pedido?.estado).toBe("entregue");

    // despacho gravado (send_chamado + ack_recebido) p/ o pedido.
    const despacho = await prisma.despacho.findUnique({
      where: { idPedido: pedido!.idPedido },
    });
    expect(despacho).not.toBeNull();
    expect(despacho?.chipId).toBe(chipId);
    expect(despacho?.sendChamado).toBe(true);
    expect(despacho?.ackRecebido).toBe(true);

    // saldo debitado (1 envio).
    const dia = new Date();
    const saldos = await prisma.saldoDiario.findMany({ where: { chipId } });
    const consumido = saldos.reduce((s, r) => s + r.consumido, 0);
    expect(consumido).toBe(1);
    void dia;

    // o fake registrou exatamente 1 send no transporte (o do disparo).
    // (FakeTransport expõe enviosOk via o ack; aqui inferimos pelo despacho.)

    // status N/M na borda: o feedback terminal publicou entregue p/ o grupo.
    await poll(async () => eventosDisparo.length >= 1, { timeoutMs: 5_000 });
    expect(eventosDisparo).toContainEqual({
      disparoId: disparoId as string,
      grupoId,
      status: "entregue",
    });
    // N/M = 1/1 (um grupo no disparo, um terminal entregue).
    const entreguesNaBorda = eventosDisparo.filter((e) => e.status === "entregue").length;
    expect(entreguesNaBorda).toBe(1);

    // saldo ao vivo também foi publicado na borda (pós-ack).
    expect(eventosSaldo.length).toBeGreaterThanOrEqual(1);

    offFeedback();
  });
});
