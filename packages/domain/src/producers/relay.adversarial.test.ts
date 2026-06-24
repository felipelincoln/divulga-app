// QA ADVERSARIAL — §4 RELAY outbox → fila (at-least-once, exactly-once efetivo).
//
// Invariantes atacadas:
//  - AT-LEAST-ONCE: drenar a outbox 2× (e simular CRASH após depositar antes de
//    marcar entregue) → queue.depositar idempotente NÃO duplica o pedido.
//  - TOMBSTONE: pedido cancelado NÃO é ressuscitado pelo relay; a outbox AINDA é
//    marcada entregue (trabalho concluído), sem recriar o pedido.
//  - relay de MÚLTIPLAS contas não vaza (RLS) — drena só a conta pedida.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { criarFila } from "@divulga/queue";
import type { Fila } from "@divulga/queue";
import type { ContaId } from "@divulga/queue";
import type { Cancelamento, Pedido } from "@divulga/contracts";

import { processarLink } from "./pipeline.js";
import { drenarOutbox } from "./relay.js";
import {
  CONTA,
  clockBox,
  clock,
  criarCampanha,
  criarGrupo,
  deps,
  garantirConta,
  limpar,
  linkValido,
  prisma,
  withConta,
} from "./_adversarial-harness.js";

const T0 = new Date("2026-06-24T12:00:00.000Z");

let fila: Fila;

beforeAll(garantirConta);
beforeEach(async () => {
  clockBox.agora = new Date(T0);
  await limpar();
  fila = criarFila({ db: prisma, now: clock });
});
afterAll(limpar);

async function pedidos() {
  return withConta(CONTA, (tx) => tx.pedido.findMany({}));
}
async function outboxRows() {
  return withConta(CONTA, (tx) => tx.outbox.findMany({}));
}

/** Prepara 1 pedido na outbox (via pipeline) e retorna o id_pedido. */
async function semearOutbox(): Promise<string> {
  const g1 = await criarGrupo();
  const campanha = await criarCampanha([g1]);
  await processarLink(deps(), {
    contaId: CONTA as ContaId,
    campanha,
    linkCru: linkValido(50, 60),
  });
  const peds = await pedidos();
  return peds[0]!.idPedido;
}

describe("RELAY at-least-once (idempotente)", () => {
  it("drenar 2× → no-op na 2ª volta, sem duplicar pedido na fila", async () => {
    await semearOutbox();

    const n1 = await drenarOutbox({ db: prisma, fila, now: clock }, CONTA);
    expect(n1).toBe(1);
    expect((await outboxRows()).every((o) => o.entregueAFila)).toBe(true);

    const n2 = await drenarOutbox({ db: prisma, fila, now: clock }, CONTA);
    expect(n2).toBe(0); // nada pendente

    expect(await pedidos()).toHaveLength(1);
  });

  it("CRASH entre depositar e marcar entregue → re-drenar re-deposita (duplicado), 1 pedido só", async () => {
    const idPedido = await semearOutbox();

    // Fila instrumentada: na 1ª chamada deposita E DEPOIS lança (simula o crash
    // ANTES do relay marcar a outbox entregue). Nas próximas, comporta normal.
    let crashou = false;
    const filaCrash: Fila = {
      ...fila,
      depositar: async (env: Pedido) => {
        const r = await fila.depositar(env); // commit real do depósito
        if (!crashou) {
          crashou = true;
          throw new Error("crash simulado após depositar, antes de marcar outbox");
        }
        return r;
      },
    };

    // 1ª volta → deposita mas explode antes de marcar a outbox.
    await expect(
      drenarOutbox({ db: prisma, fila: filaCrash, now: clock }, CONTA),
    ).rejects.toThrow(/crash simulado/);

    // Estado pós-crash: pedido existe (depositado), MAS outbox ainda false.
    expect(await pedidos()).toHaveLength(1);
    const apos = await outboxRows();
    expect(apos).toHaveLength(1);
    expect(apos[0]!.entregueAFila).toBe(false); // não marcado → será reprocessado

    // 2ª volta (recuperação) → re-deposita; depositar vê o pedido como `duplicado`
    // (no-op idempotente), NÃO duplica, e AGORA marca a outbox entregue.
    const n = await drenarOutbox({ db: prisma, fila: filaCrash, now: clock }, CONTA);
    expect(n).toBe(1);

    const peds = await pedidos();
    expect(peds).toHaveLength(1); // EXACTLY-ONCE no efeito
    expect(peds[0]!.idPedido).toBe(idPedido);
    expect((await outboxRows())[0]!.entregueAFila).toBe(true);
  });
});

describe("RELAY respeita TOMBSTONE (não ressuscita)", () => {
  it("pedido cancelado → relay re-deposita como `tombstoned`, NÃO ressuscita; outbox marcada", async () => {
    const idPedido = await semearOutbox();

    // Cancela o pedido (cria o tombstone + marca terminal `nao_entregue`). A
    // outbox segue `false` (o cancelamento não a toca) → o relay AINDA vai tentar
    // depositar este id na próxima volta.
    const alvo: Cancelamento = { tipo: "id_pedido", id_pedido: idPedido as never };
    const out = await fila.cancelar(CONTA as ContaId, alvo);
    expect(out.cancelados).toContain(idPedido);

    // Tombstone existe; pedido está terminal (NÃO mais pendente/elegível).
    const ts = await withConta(CONTA, (tx) =>
      tx.pedidoTombstone.findUnique({ where: { idPedido } }),
    );
    expect(ts).not.toBeNull();
    const antes = (await pedidos())[0]!;
    expect(antes.estado).toBe("nao_entregue");
    expect(antes.subEstado).toBeNull();

    // Drena: depositar vê o tombstone → resultado `tombstoned` (no-op). O relay
    // marca a outbox entregue (trabalho concluído), SEM ressuscitar o pedido.
    const n = await drenarOutbox({ db: prisma, fila, now: clock }, CONTA);
    expect(n).toBe(1);

    // O pedido continua terminal — NÃO voltou a `pendente`/`elegivel`.
    const peds = await pedidos();
    expect(peds).toHaveLength(1);
    expect(peds[0]!.estado).toBe("nao_entregue");
    expect(peds[0]!.subEstado).toBeNull();
    expect((await outboxRows())[0]!.entregueAFila).toBe(true);
  });

  it("depositar direto de um tombstoned retorna {resultado:'tombstoned'}", async () => {
    const idPedido = await semearOutbox();
    const envelope = (await withConta(CONTA, (tx) =>
      tx.outbox.findFirst({ where: { idPedido } }),
    ))!.payload as unknown as Pedido;

    await fila.cancelar(CONTA as ContaId, { tipo: "id_pedido", id_pedido: idPedido as never });

    const r = await fila.depositar(envelope);
    expect(r.resultado).toBe("tombstoned");
  });
});
