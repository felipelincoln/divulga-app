// Integração: NOTIFICAÇÕES. 05-specs §"Notificações".
//
// Roda contra o Postgres real do docker (DATABASE_URL), como os demais testes de
// integração do pacote. Cobre as invariantes travadas:
//  - COALESCÊNCIA: 2 emits do mesmo evento na mesma janela = 1 linha, contador 2;
//  - JANELA POR-TIPO: cruzar o bucket temporal abre notificação nova;
//  - AUTO-RESOLUÇÃO: o estado oposto marca resolvidoEm na notificação aberta;
//  - GATE grupo_descoberto: só nasce quando há pedido esperando sem cobertura;
//  - listar / contarNaoLidas / marcarLida / marcarTodasLidas;
//  - hook onNotificacao recebe criada/coalescida/resolvida/lida.

import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";

import {
  emitir,
  resolver,
  listar,
  contarNaoLidas,
  marcarLida,
  marcarTodasLidas,
  dedupKeyPadrao,
  CATALOGO,
} from "./index.js";
import { NotificacaoHub, type NotificacaoEvento } from "./hook.js";
import type { NotificacoesDeps } from "./notificacoes.js";

const CONTA = CONTA_PADRAO;
let agora = new Date("2026-06-24T12:00:00.000Z");

let testHub: NotificacaoHub;
let eventos: NotificacaoEvento[];
let deps: NotificacoesDeps;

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
    tx.grupo.create({ data: { id, contaId: CONTA, jid: `${id}@g.us`, subject: "grupo" } }),
  );
  return id;
}

/** Semeia um pedido pendente aguardando cobertura num grupo (gate do grupo_descoberto). */
async function semearPedidoSemCobertura(grupoId: string): Promise<void> {
  await withConta(CONTA, (tx) =>
    tx.pedido.create({
      data: {
        idPedido: randomUUID().replace(/-/g, "").slice(0, 26),
        contaId: CONTA,
        grupoId,
        origem: "campanha",
        batchId: randomUUID(),
        rateKey: grupoId,
        post: { tipo: "card", texto: "x" } as object,
        estado: "pendente",
        subEstado: "aguardando_cobertura",
        depositadoEm: agora,
      },
    }),
  );
}

async function limpar(): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.notificacao.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.grupo.deleteMany({});
  });
}

beforeAll(async () => {
  await garantirConta();
});

beforeEach(async () => {
  agora = new Date("2026-06-24T12:00:00.000Z");
  testHub = new NotificacaoHub();
  eventos = [];
  testHub.onNotificacao((e) => eventos.push(e));
  deps = { db: prisma, hub: testHub, now: () => agora };
  await limpar();
});

afterEach(async () => {
  await limpar();
});

describe("emitir — coalescência por dedup_key", () => {
  it("2 emits do mesmo evento na mesma janela = 1 linha, contador 2", async () => {
    const chipId = randomUUID();

    const r1 = await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    const r2 = await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });

    expect(r1!.coalesceu).toBe(false);
    expect(r1!.contador).toBe(1);
    expect(r2!.coalesceu).toBe(true);
    expect(r2!.contador).toBe(2);
    expect(r2!.id).toBe(r1!.id); // mesma linha.

    const linhas = await withConta(CONTA, (tx) =>
      tx.notificacao.findMany({ where: { contaId: CONTA, tipo: "chip_caiu" } }),
    );
    expect(linhas).toHaveLength(1);

    // hook: criada depois coalescida.
    expect(eventos.map((e) => e.kind)).toEqual(["criada", "coalescida"]);
    expect(eventos[1]!.contador).toBe(2);
  });

  it("entidades distintas não coalescem", async () => {
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: randomUUID() });
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: randomUUID() });
    const n = await withConta(CONTA, (tx) =>
      tx.notificacao.count({ where: { contaId: CONTA, tipo: "chip_caiu" } }),
    );
    expect(n).toBe(2);
  });
});

describe("janela POR-TIPO", () => {
  it("cruzar o bucket temporal abre notificação nova (não coalesce)", async () => {
    const chipId = randomUUID();
    const janela = CATALOGO.chip_caiu.janelaMs;

    const r1 = await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    // avança além da janela → bucket diferente → dedup_key diferente.
    agora = new Date(agora.getTime() + janela + 1000);
    const r2 = await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });

    expect(r2!.coalesceu).toBe(false);
    expect(r2!.id).not.toBe(r1!.id);

    const n = await withConta(CONTA, (tx) =>
      tx.notificacao.count({ where: { contaId: CONTA, tipo: "chip_caiu" } }),
    );
    expect(n).toBe(2);
  });

  it("a janela do dedupKey é a do tipo (alarme curto != aviso longo)", () => {
    const ref = "x";
    const base = agora.getTime();
    // dentro de 5min: chip_caiu (janela 5min) mesmo bucket; quota_proxima (30min) idem.
    const k1 = dedupKeyPadrao("chip_caiu", ref, base);
    const k2 = dedupKeyPadrao("chip_caiu", ref, base + 6 * 60_000);
    expect(k1).not.toBe(k2); // 6min > janela de 5min → bucket novo.
  });
});

describe("auto-resolução pelo estado oposto", () => {
  it("resolver() seta resolvidoEm na notificação aberta", async () => {
    const chipId = randomUUID();
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });

    const n = await resolver(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    expect(n).toBe(1);

    const [v] = (await listar(deps, CONTA, {})).itens;
    expect(v!.resolvidoEm).toBeInstanceOf(Date);

    expect(eventos.at(-1)!.kind).toBe("resolvida");
  });

  it("resolver é idempotente (já resolvida = no-op)", async () => {
    const chipId = randomUUID();
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    expect(await resolver(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId })).toBe(1);
    expect(await resolver(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId })).toBe(0);
  });

  it("re-emitir após resolver REABRE (resolvidoEm volta a null, contador reseta)", async () => {
    const chipId = randomUUID();
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    await resolver(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });

    const r = await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    expect(r!.coalesceu).toBe(true); // mesma janela → mesma linha.
    expect(r!.contador).toBe(1); // contador reabriu (era resolvida).

    const [v] = (await listar(deps, CONTA, {})).itens;
    expect(v!.resolvidoEm).toBeNull();
  });
});

describe("gate de relevância — grupo_descoberto", () => {
  it("não nasce sem pedido esperando cobertura (discovery silencioso)", async () => {
    const grupoId = await criarGrupo();
    const r = await emitir(deps, CONTA, { tipo: "grupo_descoberto", entidadeRef: grupoId });
    expect(r).toBeNull();
    const n = await withConta(CONTA, (tx) =>
      tx.notificacao.count({ where: { contaId: CONTA } }),
    );
    expect(n).toBe(0);
  });

  it("nasce quando há pedido pendente aguardando cobertura", async () => {
    const grupoId = await criarGrupo();
    await semearPedidoSemCobertura(grupoId);
    const r = await emitir(deps, CONTA, { tipo: "grupo_descoberto", entidadeRef: grupoId });
    expect(r).not.toBeNull();
    expect(r!.coalesceu).toBe(false);
  });

  it("gate injetável sobrepõe a consulta default", async () => {
    const grupoId = randomUUID();
    const depsGate: NotificacoesDeps = {
      ...deps,
      haPedidoEsperandoCobertura: async () => true,
    };
    const r = await emitir(depsGate, CONTA, {
      tipo: "grupo_descoberto",
      entidadeRef: grupoId,
    });
    expect(r).not.toBeNull();
  });
});

describe("listar / contar / marcar", () => {
  it("contarNaoLidas reflete emissões e marcações", async () => {
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: randomUUID() });
    await emitir(deps, CONTA, { tipo: "chip_deslogado", entidadeRef: randomUUID() });
    expect(await contarNaoLidas(deps, CONTA)).toBe(2);

    const { itens } = await listar(deps, CONTA, { lida: false });
    expect(await marcarLida(deps, CONTA, itens[0]!.id)).toBe(true);
    expect(await contarNaoLidas(deps, CONTA)).toBe(1);
    expect(eventos.at(-1)!.kind).toBe("lida");
  });

  it("marcarLida em id inexistente = false (no-op)", async () => {
    expect(await marcarLida(deps, CONTA, randomUUID())).toBe(false);
  });

  it("marcarTodasLidas zera o badge", async () => {
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: randomUUID() });
    await emitir(deps, CONTA, { tipo: "chip_estacionado", entidadeRef: randomUUID() });
    expect(await marcarTodasLidas(deps, CONTA)).toBe(2);
    expect(await contarNaoLidas(deps, CONTA)).toBe(0);
  });

  it("listar filtra por lida e pagina por cursor", async () => {
    for (let i = 0; i < 3; i++) {
      await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: randomUUID() });
      agora = new Date(agora.getTime() + 1000);
    }
    const pag1 = await listar(deps, CONTA, { limite: 2 });
    expect(pag1.itens).toHaveLength(2);
    expect(pag1.proximoCursor).not.toBeNull();

    const pag2 = await listar(deps, CONTA, { limite: 2, cursor: pag1.proximoCursor! });
    expect(pag2.itens).toHaveLength(1);
    expect(pag2.proximoCursor).toBeNull();

    // sem sobreposição entre páginas.
    const ids = new Set([...pag1.itens, ...pag2.itens].map((i) => i.id));
    expect(ids.size).toBe(3);

    // filtro lida=true vazio inicialmente.
    expect((await listar(deps, CONTA, { lida: true })).itens).toHaveLength(0);
  });

  it("view expõe entidadeRef, contador e severidade default do catálogo", async () => {
    const chipId = randomUUID();
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    await emitir(deps, CONTA, { tipo: "chip_caiu", entidadeRef: chipId });
    const [v] = (await listar(deps, CONTA, {})).itens;
    expect(v!.entidadeRef).toBe(chipId);
    expect(v!.contador).toBe(2);
    expect(v!.severidade).toBe(CATALOGO.chip_caiu.severidade);
  });
});
