// QA ADVERSARIAL — §5 INGESTÃO (dedup cross-chip) + §2 REAÇÃO monotônica.
//
// Invariantes atacadas:
//  - DEDUP ingestão: mesmo grupo_entrada×messageId processado por 2 chips
//    CONCORRENTES → pipeline roda 1× só (1 vencedor; outro ignorado_duplicado).
//  - REAÇÃO monotônica: ⌛ → terminal nunca regride; re-fechar é idempotente.
//  - link inválido → ❌ (x); sem cobertura → ❌; todos em cooldown → ⚠️.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ContaId } from "@divulga/queue";

import { onInbound } from "./ingestao.js";
import {
  abrirLinkStatus,
  fecharLinkStatusFanout,
  transicaoFanout,
} from "./link-status.js";
import type { IngestaoDeps } from "./ingestao.js";
import type { ProcessarLinkResultado } from "./tipos.js";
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

async function statusRows() {
  return withConta(CONTA, (tx) => tx.campanhaLinkStatus.findMany({}));
}
async function pedidos() {
  return withConta(CONTA, (tx) => tx.pedido.findMany({}));
}

describe("DEDUP ingestão cross-chip", () => {
  it("2 chips CONCORRENTES na mesma messageId → pipeline roda 1× (1 vencedor)", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const ingDeps: IngestaoDeps = {
      ...deps(),
      carregarCampanhaPorGrupoEntrada: async () => campanha,
    };
    const messageId = "wire-concorrente";
    const base = {
      contaId: CONTA as ContaId,
      grupoEntradaJid: "entrada@g.us",
      messageId,
      key: { id: messageId },
      texto: `oferta ${linkValido(7, 8)}`,
    };

    const [r1, r2] = await Promise.all([
      onInbound(ingDeps, { ...base, chipId: "chip-1" }),
      onInbound(ingDeps, { ...base, chipId: "chip-2" }),
    ]);

    const desfechos = [r1.desfecho, r2.desfecho].sort();
    expect(desfechos).toEqual(["ignorado_duplicado", "processado"]);

    // EXATAMENTE 1 link status, 1 pedido — o vencedor único rodou o pipeline.
    expect(await statusRows()).toHaveLength(1);
    expect(await pedidos()).toHaveLength(1);
  });

  it("ALTA concorrência: 6 chips na mesma messageId → 1 processado, 5 duplicados", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const ingDeps: IngestaoDeps = {
      ...deps(),
      carregarCampanhaPorGrupoEntrada: async () => campanha,
    };
    const messageId = "wire-stampede";
    const base = {
      contaId: CONTA as ContaId,
      grupoEntradaJid: "entrada@g.us",
      messageId,
      key: { id: messageId },
      texto: `link ${linkValido(9, 10)}`,
    };

    const rs = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        onInbound(ingDeps, { ...base, chipId: `chip-${i}` }),
      ),
    );
    const processados = rs.filter((r) => r.desfecho === "processado");
    const duplicados = rs.filter((r) => r.desfecho === "ignorado_duplicado");
    expect(processados).toHaveLength(1);
    expect(duplicados).toHaveLength(5);

    expect(await pedidos()).toHaveLength(1);
  });

  it("messageId DIFERENTE no mesmo grupo → roda de novo (dedup é por messageId)", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const ingDeps: IngestaoDeps = {
      ...deps(),
      carregarCampanhaPorGrupoEntrada: async () => campanha,
    };
    const mk = (messageId: string) => ({
      contaId: CONTA as ContaId,
      grupoEntradaJid: "entrada@g.us",
      messageId,
      key: { id: messageId },
      texto: `oferta ${linkValido(1, 2)}`,
      chipId: "chip-1",
    });

    const r1 = await onInbound(ingDeps, mk("m-1"));
    const r2 = await onInbound(ingDeps, mk("m-2"));
    expect(r1.desfecho).toBe("processado");
    expect(r2.desfecho).toBe("processado");
    // mesmo produto/grupo/ciclo → 2º link é dedup por COOLDOWN, não duplica pedido.
    expect(await pedidos()).toHaveLength(1);
    expect(await statusRows()).toHaveLength(2); // 2 mensagens distintas logadas
  });
});

describe("REAÇÃO monotônica (CAS reacao_aplicada=ampulheta)", () => {
  it("⌛ → ✅ uma vez; fechar de novo NÃO regride e devolve null", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const ld = { db: deps().db, now: deps().now };
    const linkStatusId = await abrirLinkStatus(ld, {
      contaId: CONTA,
      campanhaId: campanha.campanhaId,
      messageId: "m-mono",
      key: {},
      linkCru: linkValido(3, 4),
    });

    const sucesso: ProcessarLinkResultado = {
      desfecho: "resolvido",
      gruposEsperados: 1,
      gruposDisparados: 1,
      gruposEmCooldown: 0,
      jaProcessado: false,
    };
    const a = await fecharLinkStatusFanout(ld, linkStatusId, CONTA, sucesso);
    expect(a).toBe("check");

    // Tentar regredir para ❌ depois — CAS bloqueia: retorna null, estado mantém ✅.
    const falha: ProcessarLinkResultado = {
      desfecho: "link_invalido",
      gruposEsperados: 0,
      gruposDisparados: 0,
      gruposEmCooldown: 0,
      jaProcessado: false,
    };
    const b = await fecharLinkStatusFanout(ld, linkStatusId, CONTA, falha);
    expect(b).toBeNull();

    const st = (await statusRows())[0]!;
    expect(st.reacaoAplicada).toBe("check");
    expect(st.status).toBe("concluido");
  });

  it("erro_transitorio mantém ⌛ (não fixa terminal) → reagendável", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const ld = { db: deps().db, now: deps().now };
    const linkStatusId = await abrirLinkStatus(ld, {
      contaId: CONTA,
      campanhaId: campanha.campanhaId,
      messageId: "m-trans",
      key: {},
      linkCru: "x",
    });

    const transitorio: ProcessarLinkResultado = {
      desfecho: "erro_transitorio",
      gruposEsperados: 0,
      gruposDisparados: 0,
      gruposEmCooldown: 0,
      jaProcessado: false,
    };
    const r = await fecharLinkStatusFanout(ld, linkStatusId, CONTA, transitorio);
    expect(r).toBeNull();

    const st = (await statusRows())[0]!;
    expect(st.reacaoAplicada).toBe("ampulheta"); // ainda ⌛
    expect(st.status).toBe("recebido");

    // Depois resolve com sucesso → AGORA fixa ✅ (saiu de ⌛ a 1ª vez).
    const sucesso: ProcessarLinkResultado = {
      desfecho: "resolvido",
      gruposEsperados: 1,
      gruposDisparados: 1,
      gruposEmCooldown: 0,
      jaProcessado: false,
    };
    const r2 = await fecharLinkStatusFanout(ld, linkStatusId, CONTA, sucesso);
    expect(r2).toBe("check");
  });

  it("link inválido (ingestão real) → ❌ x", async () => {
    const g1 = await criarGrupo();
    const campanha = await criarCampanha([g1]);
    const ingDeps: IngestaoDeps = {
      ...deps(),
      carregarCampanhaPorGrupoEntrada: async () => campanha,
    };
    const r = await onInbound(ingDeps, {
      contaId: CONTA as ContaId,
      grupoEntradaJid: "entrada@g.us",
      messageId: "m-inv",
      key: {},
      texto: `link ${"https://shopee.com.br/x#invalido"}`,
      chipId: "chip-1",
    });
    expect(r.desfecho).toBe("processado");
    expect(r.reacao).toBe("x");
    expect(await pedidos()).toHaveLength(0);

    const st = (await statusRows())[0]!;
    expect(st.reacaoAplicada).toBe("x");
    expect(st.status).toBe("nao_disparou");
  });

  it("transicaoFanout (pura): cobre os 4 desfechos da reação", () => {
    const r = (over: Partial<ProcessarLinkResultado>): ProcessarLinkResultado => ({
      desfecho: "resolvido",
      gruposEsperados: 2,
      gruposDisparados: 2,
      gruposEmCooldown: 0,
      jaProcessado: false,
      ...over,
    });
    expect(transicaoFanout(r({})).reacao).toBe("check"); // todos
    expect(transicaoFanout(r({ gruposDisparados: 1 })).reacao).toBe("warn"); // parcial
    expect(transicaoFanout(r({ gruposDisparados: 0, gruposEmCooldown: 2 })).reacao).toBe("warn"); // todos cooldown
    expect(transicaoFanout(r({ desfecho: "link_invalido", gruposEsperados: 0, gruposDisparados: 0 })).reacao).toBe("x");
    expect(transicaoFanout(r({ desfecho: "erro_transitorio" })).reacao).toBe("ampulheta");
  });
});
