// QA ADVERSARIAL — §1 PIPELINE de campanha (reserva de cooldown + id_pedido
// determinístico + fan-out). Tenta QUEBRAR as garantias com concorrência real
// (Promise.all → transações distintas no pool) e replay.
//
// Invariantes atacadas:
//  - COOLDOWN double-reserve: 2 processamentos concorrentes do mesmo
//    produto×grupo×ciclo → EXATAMENTE 1 reserva, 1 pedido (ON CONFLICT).
//  - ciclo+1 (época seguinte) → reserva DE NOVO (não é descarte).
//  - 2 grupos → 2 reservas independentes.
//  - id_pedido DETERMINÍSTICO: mesmo (conta,produto,grupo,ciclo) → mesmo id
//    (reprocessar não duplica pedido); ciclos diferentes → ids diferentes.
//  - FAN-OUT: N grupos elegíveis → N pedidos com ids distintos; grupos já
//    reservados são pulados (parcial).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ContaId, GrupoId } from "@divulga/queue";

import { processarLink } from "./pipeline.js";
import { idPedidoCampanha, cicloCooldown } from "./ids.js";
import {
  CONTA,
  clockBox,
  criarCampanha,
  criarGrupo,
  deps,
  garantirConta,
  limpar,
  linkValido,
  withConta,
} from "./_adversarial-harness.js";

const T0 = new Date("2026-06-24T12:00:00.000Z");

beforeAll(garantirConta);
beforeEach(async () => {
  clockBox.agora = new Date(T0);
  await limpar();
});
afterAll(limpar);

async function reservas() {
  return withConta(CONTA, (tx) => tx.reservaCooldown.findMany({}));
}
async function pedidos() {
  return withConta(CONTA, (tx) => tx.pedido.findMany({}));
}
async function outboxRows() {
  return withConta(CONTA, (tx) => tx.outbox.findMany({}));
}

describe("COOLDOWN double-reserve (concorrência)", () => {
  it("2 processamentos CONCORRENTES do mesmo produto×grupo×ciclo → 1 reserva, 1 pedido", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const link = linkValido(11, 22);

    // Dispara as duas passagens SIMULTANEAMENTE. Cada processarLink abre suas
    // próprias TXs withConta (uma por grupo); o INSERT ... ON CONFLICT DO NOTHING
    // serializa na PK composta → só 1 vence a reserva, o outro insere 0 linhas.
    const [r1, r2] = await Promise.all([
      processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link }),
      processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link }),
    ]);

    // Exatamente um lado disparou o grupo; o outro o viu em cooldown.
    const disparados = [r1, r2].map((r) => r.gruposDisparados).sort();
    const emCooldown = [r1, r2].map((r) => r.gruposEmCooldown).sort();
    expect(disparados).toEqual([0, 1]);
    expect(emCooldown).toEqual([0, 1]);

    expect(await reservas()).toHaveLength(1);
    expect(await pedidos()).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(1);
  });

  it("ALTA concorrência: 8 passagens simultâneas → ainda 1 reserva/pedido", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const link = linkValido(33, 44);

    const N = 8;
    const rs = await Promise.all(
      Array.from({ length: N }, () =>
        processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link }),
      ),
    );

    const totalDisparados = rs.reduce((a, r) => a + r.gruposDisparados, 0);
    expect(totalDisparados).toBe(1); // exatamente UM vencedor entre os 8

    expect(await reservas()).toHaveLength(1);
    expect(await pedidos()).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(1);
  });

  it("ciclo SEGUINTE (época+1) → reserva DE NOVO (não é descarte)", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const link = linkValido(55, 66);

    const r1 = await processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link });
    expect(r1.gruposDisparados).toBe(1);

    // Mesmo ciclo → no-op (dedup).
    const rMesmo = await processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link });
    expect(rMesmo.gruposDisparados).toBe(0);
    expect(rMesmo.gruposEmCooldown).toBe(1);

    // Avança o relógio para a PRÓXIMA época (floor muda) → deve reservar de novo.
    clockBox.agora = new Date(T0.getTime() + campanha.cooldownDuracaoMs);
    const r2 = await processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link });
    expect(r2.gruposDisparados).toBe(1);

    // 2 reservas (ciclos distintos), 2 pedidos (ids distintos).
    const res = await reservas();
    expect(res).toHaveLength(2);
    expect(new Set(res.map((r) => r.cicloCooldown.toString())).size).toBe(2);
    const peds = await pedidos();
    expect(peds).toHaveLength(2);
    expect(new Set(peds.map((p) => p.idPedido)).size).toBe(2);
  });

  it("2 GRUPOS → 2 reservas independentes no mesmo ciclo", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const campanha = await criarCampanha([g1, g2]);

    const r = await processarLink(deps(), {
      contaId: CONTA as ContaId,
      campanha,
      linkCru: linkValido(77, 88),
    });
    expect(r.gruposDisparados).toBe(2);

    const res = await reservas();
    expect(res).toHaveLength(2);
    expect(new Set(res.map((r) => r.grupoId)).size).toBe(2);
    // mesma PK exceto grupo → ids de pedido distintos.
    expect(new Set(res.map((r) => r.idPedido)).size).toBe(2);
  });
});

describe("id_pedido DETERMINÍSTICO", () => {
  it("reprocessar (mesmo conta,produto,grupo,ciclo) NÃO duplica pedido e reusa o MESMO id", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const link = linkValido(91, 19);

    await processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link });
    const ped1 = (await pedidos())[0]!;

    // Reprocessa 3× no mesmo ciclo.
    for (let i = 0; i < 3; i++) {
      await processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link });
    }
    const peds = await pedidos();
    expect(peds).toHaveLength(1);
    expect(peds[0]!.idPedido).toBe(ped1.idPedido);

    // O id bate com o cálculo determinístico independente.
    const produtoCanonicoId = (await withConta(CONTA, (tx) =>
      tx.reservaCooldown.findMany({}),
    ))[0]!.produtoCanonicoId;
    const ciclo = cicloCooldown(T0.getTime(), campanha.cooldownDuracaoMs);
    const idEsperado = idPedidoCampanha({
      contaId: CONTA,
      produtoCanonicoId,
      grupoId: g1,
      ciclo,
    });
    expect(ped1.idPedido).toBe(idEsperado);
  });

  it("ciclos DIFERENTES → ids de pedido diferentes", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const link = linkValido(13, 31);

    await processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link });
    clockBox.agora = new Date(T0.getTime() + campanha.cooldownDuracaoMs * 2);
    await processarLink(deps(), { contaId: CONTA as ContaId, campanha, linkCru: link });

    const ids = (await pedidos()).map((p) => p.idPedido);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe("FAN-OUT por grupos elegíveis", () => {
  it("N grupos → N pedidos com ids DETERMINÍSTICOS distintos", async () => {
    const grupos = (await Promise.all([criarGrupo(), criarGrupo(), criarGrupo(), criarGrupo()])) as GrupoId[];
    const campanha = await criarCampanha(grupos);

    const r = await processarLink(deps(), {
      contaId: CONTA as ContaId,
      campanha,
      linkCru: linkValido(100, 200),
    });
    expect(r.gruposEsperados).toBe(4);
    expect(r.gruposDisparados).toBe(4);

    const peds = await pedidos();
    expect(peds).toHaveLength(4);
    expect(new Set(peds.map((p) => p.idPedido)).size).toBe(4);
    // todos no mesmo grupo-set, cada um amarrado ao seu grupo.
    expect(new Set(peds.map((p) => p.grupoId))).toEqual(new Set(grupos));
  });

  it("PARCIAL: grupos já reservados são pulados; só os novos disparam", async () => {
    const g1 = await criarGrupo();
    const g2 = await criarGrupo();
    const link = linkValido(101, 202);

    // 1ª campanha cobre só g1 → reserva g1 neste ciclo.
    const camp1 = await criarCampanha([g1]);
    await processarLink(deps(), { contaId: CONTA as ContaId, campanha: camp1, linkCru: link });

    // 2ª passagem com AMBOS grupos, mesmo produto/ciclo → g1 em cooldown, g2 novo.
    const camp2 = await criarCampanha([g1, g2]);
    const r = await processarLink(deps(), { contaId: CONTA as ContaId, campanha: camp2, linkCru: link });

    expect(r.gruposEsperados).toBe(2);
    expect(r.gruposDisparados).toBe(1); // só g2
    expect(r.gruposEmCooldown).toBe(1); // g1 já reservado

    const res = await reservas();
    expect(res).toHaveLength(2);
    expect(new Set(res.map((r) => r.grupoId))).toEqual(new Set([g1, g2]));
  });
});
