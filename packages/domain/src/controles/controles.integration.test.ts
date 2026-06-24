// Integração: CONTROLES (forçar + reverter). controles.md.
//
// Roda contra o Postgres real do docker (DATABASE_URL do env), como os demais
// testes de integração do pacote. Cobre as invariantes travadas:
//  - reverter idempotente por batch_id (2x = no-op, mesmo relatório);
//  - forçar gera id distinto do normal e NÃO dobra (double-click idempotente);
//  - revogar-ao-confirmar (em voo → revoga quando o ack chega);
//  - forçar bloqueado quando há original não-terminal em voo.

import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma, withConta, CONTA_PADRAO } from "@divulga/db";
import { criarFila } from "@divulga/queue";
import type { ContaId, Fila, GrupoId } from "@divulga/queue";
import type { Jid, MessageId, Pedido, Transport } from "@divulga/contracts";

import { cicloCooldown, idPedidoCampanha } from "../producers/ids.js";
import { forcar } from "./forcar.js";
import { idPedidoForcado, derivarForcadoSeq } from "./ids.js";
import { reverter, revogarAoConfirmar } from "./reverter.js";
import type { ItemRelatorio, ReverterDeps } from "./reverter.js";

const CONTA = CONTA_PADRAO;
const COOLDOWN_MS = 43_200_000;
let agora = new Date("2026-06-24T12:00:00.000Z");
const clock = () => agora;

let fila: Fila;

// ── Transporte stub que registra revokes (e pode falhar p/ "fora_da_janela"). ──
interface RevokeReg {
  jid: string;
  messageId: string;
}
class TransporteStub {
  readonly revokes: RevokeReg[] = [];
  falhar = false;
  async revoke(jid: Jid, messageId: MessageId): Promise<void> {
    this.revokes.push({ jid, messageId });
    if (this.falhar) throw new Error("fora da janela");
  }
}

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

async function jidDoGrupo(grupoId: string): Promise<string> {
  const g = await withConta(CONTA, (tx) =>
    tx.grupo.findUnique({ where: { id: grupoId }, select: { jid: true } }),
  );
  return g!.jid;
}

async function criarProduto(): Promise<string> {
  const id = randomUUID();
  await prisma.produtoCanonico.create({
    data: {
      id,
      shopId: BigInt(Math.floor(Math.random() * 1e9)),
      itemId: BigInt(Math.floor(Math.random() * 1e9)),
      nome: "produto",
    },
  });
  return id;
}

async function criarChip(): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) => tx.chip.create({ data: { id, contaId: CONTA, label: "chip" } }));
  return id;
}

async function criarCampanha(): Promise<string> {
  const id = randomUUID();
  await withConta(CONTA, (tx) =>
    tx.campanha.create({ data: { id, contaId: CONTA, nome: "camp", diasSemana: [] } }),
  );
  return id;
}

function postFake(): Pedido["post"] {
  return { tipo: "card", texto: "forçado" } as Pedido["post"];
}

/** Insere um pedido + despacho diretamente (simula um envio já realizado). */
async function semearDespacho(opts: {
  campanhaId: string;
  grupoId: string;
  chipId: string;
  idPedido: string;
  messageId: string;
  estado: "pendente" | "entregue";
  subEstado?: string | null;
  sendChamado: boolean;
  ackRecebido: boolean;
}): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.pedido.create({
      data: {
        idPedido: opts.idPedido,
        contaId: CONTA,
        grupoId: opts.grupoId,
        origem: "campanha",
        batchId: opts.campanhaId,
        rateKey: opts.grupoId,
        post: postFake() as object,
        estado: opts.estado,
        subEstado: (opts.subEstado ?? null) as never,
        depositadoEm: agora,
      },
    });
    await tx.despacho.create({
      data: {
        idPedido: opts.idPedido,
        contaId: CONTA,
        chipId: opts.chipId,
        messageId: opts.messageId,
        batchId: opts.campanhaId,
        sendChamado: opts.sendChamado,
        ackRecebido: opts.ackRecebido,
        despachadoEm: agora,
      },
    });
  });
}

async function limpar(): Promise<void> {
  await withConta(CONTA, async (tx) => {
    await tx.loteReverter.deleteMany({});
    await tx.acaoForcar.deleteMany({});
    await tx.outbox.deleteMany({});
    await tx.reservaCooldown.deleteMany({});
    await tx.despacho.deleteMany({});
    await tx.pedidoTombstone.deleteMany({});
    await tx.pedido.deleteMany({});
    await tx.saldoDiario.deleteMany({});
    await tx.leaseRaia.deleteMany({});
    await tx.chipGrupo.deleteMany({});
    await tx.campanhaGrupo.deleteMany({});
    await tx.campanha.deleteMany({});
    await tx.chip.deleteMany({});
    await tx.grupo.deleteMany({});
  });
  await prisma.produtoCanonico.deleteMany({});
}

beforeAll(async () => {
  await garantirConta();
});
beforeEach(async () => {
  agora = new Date("2026-06-24T12:00:00.000Z");
  await limpar();
  fila = criarFila({ db: prisma, now: clock });
});
afterEach(async () => {
  await limpar();
});

// ═══════════════════════════════════════════════════════════════════════════
// FORÇAR
// ═══════════════════════════════════════════════════════════════════════════

describe("forçar", () => {
  it("gera id DISTINTO do pedido normal e grava reserva-forçada + pedido + outbox + auditoria", async () => {
    const grupo = await criarGrupo();
    const produto = await criarProduto();
    const campanha = await criarCampanha();
    const ciclo = cicloCooldown(agora.getTime(), COOLDOWN_MS);
    const idNormal = idPedidoCampanha({ contaId: CONTA, produtoCanonicoId: produto, grupoId: grupo, ciclo });

    const r = await forcar(
      { db: prisma, now: clock },
      {
        contaId: CONTA,
        campanhaId: campanha,
        linkCru: "https://shopee.com.br/x",
        produtoCanonicoId: produto,
        grupoId: grupo,
        idempotencyKey: "act-1",
        quem: "felipe",
        post: postFake(),
        rateKey: grupo,
        cooldownDuracaoMs: COOLDOWN_MS,
      },
    );

    expect(r.resultado).toBe("forcado");
    if (r.resultado !== "forcado") throw new Error("esperado forcado");
    expect(r.jaExistia).toBe(false);
    // id distinto do normal.
    expect(r.idPedido).not.toBe(idNormal);
    expect(r.idPedido).toBe(
      idPedidoForcado({ contaId: CONTA, produtoCanonicoId: produto, grupoId: grupo, ciclo, forcadoSeq: derivarForcadoSeq("act-1") }),
    );

    // pedido + outbox + reserva-forçada + acao_forcar existem.
    const pedido = await withConta(CONTA, (tx) => tx.pedido.findUnique({ where: { idPedido: r.idPedido } }));
    expect(pedido).not.toBeNull();
    const outbox = await withConta(CONTA, (tx) => tx.outbox.findUnique({ where: { idPedido: r.idPedido } }));
    expect(outbox).not.toBeNull();
    const reserva = await withConta(CONTA, (tx) =>
      tx.reservaCooldown.findFirst({ where: { idPedido: r.idPedido } }),
    );
    expect(reserva?.forcadoSeq).toBe(derivarForcadoSeq("act-1"));
    const auditoria = await withConta(CONTA, (tx) => tx.acaoForcar.findMany({}));
    expect(auditoria).toHaveLength(1);
    expect(auditoria[0]!.quem).toBe("felipe");
  });

  it("NÃO dobra: double-click (mesma idempotency_key) reusa o id e não cria 2º pedido/auditoria", async () => {
    const grupo = await criarGrupo();
    const produto = await criarProduto();
    const campanha = await criarCampanha();
    const entrada = {
      contaId: CONTA,
      campanhaId: campanha,
      linkCru: "https://shopee.com.br/x",
      produtoCanonicoId: produto,
      grupoId: grupo,
      idempotencyKey: "dup-1",
      quem: "felipe",
      post: postFake(),
      rateKey: grupo,
      cooldownDuracaoMs: COOLDOWN_MS,
    };

    const r1 = await forcar({ db: prisma, now: clock }, entrada);
    const r2 = await forcar({ db: prisma, now: clock }, entrada);

    if (r1.resultado !== "forcado" || r2.resultado !== "forcado") throw new Error("esperado forcado");
    expect(r2.idPedido).toBe(r1.idPedido);
    expect(r1.jaExistia).toBe(false);
    expect(r2.jaExistia).toBe(true);

    const pedidos = await withConta(CONTA, (tx) => tx.pedido.findMany({}));
    expect(pedidos).toHaveLength(1);
    const auditoria = await withConta(CONTA, (tx) => tx.acaoForcar.findMany({}));
    expect(auditoria).toHaveLength(1);
  });

  it("BLOQUEIA quando há original não-terminal (pendente) em voo p/ (produto × grupo × ciclo)", async () => {
    const grupo = await criarGrupo();
    const produto = await criarProduto();
    const campanha = await criarCampanha();
    const ciclo = cicloCooldown(agora.getTime(), COOLDOWN_MS);
    const idNormal = idPedidoCampanha({ contaId: CONTA, produtoCanonicoId: produto, grupoId: grupo, ciclo });

    // Semeia o ORIGINAL: reserva normal (forcado_seq='') + pedido pendente.
    await withConta(CONTA, async (tx) => {
      await tx.pedido.create({
        data: {
          idPedido: idNormal,
          contaId: CONTA,
          grupoId: grupo,
          origem: "campanha",
          batchId: campanha,
          rateKey: grupo,
          post: postFake() as object,
          estado: "pendente",
          subEstado: "aguardando_cobertura",
          depositadoEm: agora,
        },
      });
      await tx.reservaCooldown.create({
        data: {
          contaId: CONTA,
          produtoCanonicoId: produto,
          grupoId: grupo,
          cicloCooldown: ciclo,
          forcadoSeq: "",
          idPedido: idNormal,
          estado: "tentativa",
        },
      });
    });

    const r = await forcar(
      { db: prisma, now: clock },
      {
        contaId: CONTA,
        campanhaId: campanha,
        linkCru: "https://shopee.com.br/x",
        produtoCanonicoId: produto,
        grupoId: grupo,
        idempotencyKey: "blk-1",
        quem: "felipe",
        post: postFake(),
        rateKey: grupo,
        cooldownDuracaoMs: COOLDOWN_MS,
      },
    );

    expect(r.resultado).toBe("bloqueado");
    if (r.resultado === "bloqueado") expect(r.motivo).toBe("original_em_voo");
    // nada foi forçado.
    const auditoria = await withConta(CONTA, (tx) => tx.acaoForcar.findMany({}));
    expect(auditoria).toHaveLength(0);
  });

  it("NÃO bloqueia quando o original já é TERMINAL (entregue) — força um id novo no mesmo ciclo", async () => {
    const grupo = await criarGrupo();
    const produto = await criarProduto();
    const campanha = await criarCampanha();
    const ciclo = cicloCooldown(agora.getTime(), COOLDOWN_MS);
    const idNormal = idPedidoCampanha({ contaId: CONTA, produtoCanonicoId: produto, grupoId: grupo, ciclo });

    await withConta(CONTA, async (tx) => {
      await tx.pedido.create({
        data: {
          idPedido: idNormal,
          contaId: CONTA,
          grupoId: grupo,
          origem: "campanha",
          batchId: campanha,
          rateKey: grupo,
          post: postFake() as object,
          estado: "entregue",
          depositadoEm: agora,
        },
      });
      await tx.reservaCooldown.create({
        data: {
          contaId: CONTA,
          produtoCanonicoId: produto,
          grupoId: grupo,
          cicloCooldown: ciclo,
          forcadoSeq: "",
          idPedido: idNormal,
          estado: "definitiva",
        },
      });
    });

    const r = await forcar(
      { db: prisma, now: clock },
      {
        contaId: CONTA,
        campanhaId: campanha,
        linkCru: "https://shopee.com.br/x",
        produtoCanonicoId: produto,
        grupoId: grupo,
        idempotencyKey: "ok-1",
        quem: "felipe",
        post: postFake(),
        rateKey: grupo,
        cooldownDuracaoMs: COOLDOWN_MS,
      },
    );

    expect(r.resultado).toBe("forcado");
    if (r.resultado === "forcado") expect(r.idPedido).not.toBe(idNormal);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// REVERTER
// ═══════════════════════════════════════════════════════════════════════════

function depsReverter(transporte: TransporteStub | null, falharFila = false): ReverterDeps {
  return {
    db: prisma,
    now: clock,
    fila: falharFila
      ? { cancelar: async () => { throw new Error("fila fora"); } }
      : { cancelar: (c, a) => fila.cancelar(c as ContaId, a) },
    transportePorChip: () => (transporte as unknown as Transport | null),
    jidDoGrupo,
  };
}

describe("reverter", () => {
  it("cancela pendentes (tombstone) e revoga já-enviados; idempotente por batch_id (2x = no-op)", async () => {
    const grupo = await criarGrupo();
    const chip = await criarChip();
    const campanha = await criarCampanha();
    const transporte = new TransporteStub();

    // pedido A: pendente (elegivel) — sem despacho → será CANCELADO pela fila.
    const idA = randomUUID();
    await withConta(CONTA, (tx) =>
      tx.pedido.create({
        data: {
          idPedido: idA, contaId: CONTA, grupoId: grupo, origem: "campanha",
          batchId: campanha, rateKey: grupo, post: postFake() as object,
          estado: "pendente", subEstado: "elegivel", depositadoEm: agora,
        },
      }),
    );
    // pedido B: já enviado (ack) com despacho → será REVOGADO.
    const idB = randomUUID();
    await semearDespacho({
      campanhaId: campanha, grupoId: grupo, chipId: chip, idPedido: idB,
      messageId: "MSGB", estado: "entregue", sendChamado: true, ackRecebido: true,
    });

    const r1 = await reverter(depsReverter(transporte), CONTA, campanha);
    expect(r1.idempotente).toBe(false);
    const por = (id: string) => r1.relatorio.find((i) => i.idPedido === id)?.desfecho;
    expect(por(idA)).toBe("cancelado");
    expect(por(idB)).toBe("revogado");
    expect(transporte.revokes).toEqual([{ jid: await jidDoGrupo(grupo), messageId: "MSGB" }]);

    // tombstone do cancelado existe.
    const ts = await withConta(CONTA, (tx) => tx.pedidoTombstone.findUnique({ where: { idPedido: idA } }));
    expect(ts).not.toBeNull();

    // 2ª vez = no-op idempotente: mesmo relatório, SEM novo revoke.
    const r2 = await reverter(depsReverter(transporte), CONTA, campanha);
    expect(r2.idempotente).toBe(true);
    expect(r2.relatorio).toEqual(r1.relatorio);
    expect(transporte.revokes).toHaveLength(1); // não revogou de novo.

    // lote_reverter único por batch_id.
    const lotes = await withConta(CONTA, (tx) => tx.loteReverter.findMany({ where: { batchId: campanha } }));
    expect(lotes).toHaveLength(1);
  });

  it("revogar-ao-confirmar: em voo (send_chamado sem ack) vira revogacao_pendente e revoga quando o ack chega", async () => {
    const grupo = await criarGrupo();
    const chip = await criarChip();
    const campanha = await criarCampanha();
    const transporte = new TransporteStub();

    // pedido em voo: send_chamado=true, ack=false (despacho_incerto).
    const idC = randomUUID();
    await semearDespacho({
      campanhaId: campanha, grupoId: grupo, chipId: chip, idPedido: idC,
      messageId: "MSGC", estado: "pendente", subEstado: "em_lease",
      sendChamado: true, ackRecebido: false,
    });

    const r = await reverter(depsReverter(transporte), CONTA, campanha);
    const item = r.relatorio.find((i) => i.idPedido === idC)!;
    expect(item.desfecho).toBe("revogacao_pendente");
    expect(transporte.revokes).toHaveLength(0); // ainda não revogou.

    // ack chega → revogar-ao-confirmar dispara o revoke automático.
    const desf = await revogarAoConfirmar(depsReverter(transporte), CONTA, idC);
    expect(desf).toBe("revogado");
    expect(transporte.revokes).toEqual([{ jid: await jidDoGrupo(grupo), messageId: "MSGC" }]);

    // o item no relatório foi reescrito p/ "revogado".
    const lote = await withConta(CONTA, (tx) =>
      tx.loteReverter.findUnique({ where: { contaId_batchId: { contaId: CONTA, batchId: campanha } } }),
    );
    const rel = lote!.relatorio as unknown as ItemRelatorio[];
    expect(rel.find((i) => i.idPedido === idC)?.desfecho).toBe("revogado");

    // chamar revogar-ao-confirmar de novo é no-op (item não mais pendente).
    const repete = await revogarAoConfirmar(depsReverter(transporte), CONTA, idC);
    expect(repete).toBeNull();
    expect(transporte.revokes).toHaveLength(1);
  });

  it("revoke best-effort: WhatsApp recusa → fora_da_janela; número deslogado → nao_acionavel", async () => {
    const grupo = await criarGrupo();
    const chip = await criarChip();
    const campanha = await criarCampanha();

    const idForaJanela = randomUUID();
    await semearDespacho({
      campanhaId: campanha, grupoId: grupo, chipId: chip, idPedido: idForaJanela,
      messageId: "MSGFJ", estado: "entregue", sendChamado: true, ackRecebido: true,
    });

    // transporte que FALHA o revoke → fora_da_janela.
    const transporteFalho = new TransporteStub();
    transporteFalho.falhar = true;
    const r = await reverter(depsReverter(transporteFalho), CONTA, campanha);
    expect(r.relatorio.find((i) => i.idPedido === idForaJanela)?.desfecho).toBe("fora_da_janela");

    // novo batch p/ testar deslogado (transportePorChip → null).
    const campanha2 = await criarCampanha();
    const idDeslogado = randomUUID();
    await semearDespacho({
      campanhaId: campanha2, grupoId: grupo, chipId: chip, idPedido: idDeslogado,
      messageId: "MSGDL", estado: "entregue", sendChamado: true, ackRecebido: true,
    });
    const r2 = await reverter(depsReverter(null), CONTA, campanha2);
    expect(r2.relatorio.find((i) => i.idPedido === idDeslogado)?.desfecho).toBe("nao_acionavel");
  });
});
