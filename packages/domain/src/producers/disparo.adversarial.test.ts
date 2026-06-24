// QA ADVERSARIAL — §3 DISPARO RÁPIDO (passagem-livre + idempotência por
// disparo_id). Tenta QUEBRAR a idempotência com double-click/replay e
// concorrência real.
//
// Invariantes atacadas:
//  - DISPARO_ID idempotente: mesmo disparo_id reenviado (double-click/replay) →
//    MESMOS pedidos, sem duplicar; disparo_id novo → sai de novo.
//  - id_pedido determinístico por (conta × rota × disparo_id × grupo).
//  - PASSAGEM-LIVRE: sem reserva_cooldown; pedido nasce `elegivel`.
//  - replay CONCORRENTE do mesmo disparo_id → ainda 1 pedido por grupo.

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ContaId, GrupoId } from "@divulga/queue";
import type { DisparoId } from "@divulga/contracts";

import { dispararRapido } from "./disparo.js";
import { idPedidoDisparo } from "./ids.js";
import {
  CONTA,
  clockBox,
  criarGrupo,
  deps,
  garantirConta,
  limpar,
  withConta,
} from "./_adversarial-harness.js";

const T0 = new Date("2026-06-24T12:00:00.000Z");

beforeAll(garantirConta);
beforeEach(async () => {
  clockBox.agora = new Date(T0);
  await limpar();
});
afterAll(limpar);

async function pedidos() {
  return withConta(CONTA, (tx) => tx.pedido.findMany({}));
}
async function outboxRows() {
  return withConta(CONTA, (tx) => tx.outbox.findMany({}));
}
async function reservas() {
  return withConta(CONTA, (tx) => tx.reservaCooldown.findMany({}));
}

describe("DISPARO_ID idempotente (double-click / replay)", () => {
  it("replay SEQUENCIAL do mesmo disparo_id → mesmos pedidos, zero duplicação", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const disparoId = randomUUID() as DisparoId;
    const entrada = {
      contaId: CONTA as ContaId,
      disparoId,
      mensagem: "promo crua",
      grupos: [g1, g2] as GrupoId[],
    };

    const r1 = await dispararRapido(deps(), entrada);
    expect(r1.aceitos).toBe(2);
    const ids1 = (await pedidos()).map((p) => p.idPedido).sort();

    // 2 replays adicionais — todos no-op.
    const r2 = await dispararRapido(deps(), entrada);
    const r3 = await dispararRapido(deps(), entrada);
    expect(r2.aceitos).toBe(0);
    expect(r3.aceitos).toBe(0);

    const peds = await pedidos();
    expect(peds).toHaveLength(2);
    expect(peds.map((p) => p.idPedido).sort()).toEqual(ids1);
    expect(await outboxRows()).toHaveLength(2);

    // ids batem com o determinístico por (conta × disparo × grupo).
    const esperados = [g1, g2]
      .map((grupoId) => idPedidoDisparo({ contaId: CONTA, disparoId, grupoId }))
      .sort();
    expect(ids1).toEqual(esperados);
  });

  it("replay CONCORRENTE do mesmo disparo_id (double-submit) → ainda 1 pedido/grupo", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const disparoId = randomUUID() as DisparoId;
    const entrada = {
      contaId: CONTA as ContaId,
      disparoId,
      mensagem: "double submit",
      grupos: [g1, g2] as GrupoId[],
    };

    const rs = await Promise.all(
      Array.from({ length: 5 }, () => dispararRapido(deps(), entrada)),
    );
    // soma dos aceitos = exatamente 2 (um vencedor por grupo, distribuído entre as corridas).
    const totalAceitos = rs.reduce((a, r) => a + r.aceitos, 0);
    expect(totalAceitos).toBe(2);

    expect(await pedidos()).toHaveLength(2);
    expect(await outboxRows()).toHaveLength(2);
    // 1 linha de disparo (createMany skipDuplicates).
    const disp = await withConta(CONTA, (tx) => tx.disparo.findMany({}));
    expect(disp).toHaveLength(1);
  });

  it("disparo_id NOVO → sai de novo (mesmos grupos, ids distintos)", async () => {
    const g1 = await criarGrupo();
    const d1 = randomUUID() as DisparoId;
    const d2 = randomUUID() as DisparoId;

    const r1 = await dispararRapido(deps(), {
      contaId: CONTA as ContaId,
      disparoId: d1,
      mensagem: "lote A",
      grupos: [g1] as GrupoId[],
    });
    const r2 = await dispararRapido(deps(), {
      contaId: CONTA as ContaId,
      disparoId: d2,
      mensagem: "lote B",
      grupos: [g1] as GrupoId[],
    });
    expect(r1.aceitos).toBe(1);
    expect(r2.aceitos).toBe(1);

    const peds = await pedidos();
    expect(peds).toHaveLength(2);
    expect(new Set(peds.map((p) => p.idPedido)).size).toBe(2);
  });
});

describe("PASSAGEM-LIVRE (sem cooldown/política)", () => {
  it("não cria reserva_cooldown e o pedido nasce `elegivel`", async () => {
    const g1 = await criarGrupo();
    await dispararRapido(deps(), {
      contaId: CONTA as ContaId,
      disparoId: randomUUID() as DisparoId,
      mensagem: "passagem livre",
      grupos: [g1] as GrupoId[],
    });

    expect(await reservas()).toHaveLength(0);
    const peds = await pedidos();
    expect(peds).toHaveLength(1);
    expect(peds[0]!.subEstado).toBe("elegivel");
    expect(peds[0]!.politicaDisparo).toBeNull();
    // rate_key DISJUNTO de campanha (prefixo rapido:).
    expect(peds[0]!.rateKey.startsWith("rapido:")).toBe(true);
  });
});
