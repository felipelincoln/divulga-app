// REDIRECT — testes da lógica de clique. PUROS: chamam os handlers com fakes em
// memória, sem subir Fastify nem tocar Postgres.
//
// Cobertura:
//  - produto: clique grava 1 evento + 302 pro destino real
//  - produto: token inválido/forjado → 404 (e NÃO grava evento)
//  - produto: par sem wrapper → 404
//  - produto: APPEND-ONLY — 2 cliques = 2 eventos (nunca dedup)
//  - convite: grava captação + 302 pro convite do grupo escolhido
//  - convite: sem grupo elegível → evento sem_grupo_elegivel + 302 página espera
//  - convite: link inexistente → 404
//  - token: determinístico, muda por par/conta, timing-safe contra lixo

import { describe, expect, it } from "vitest";

import {
  registrarCliqueProduto,
  registrarCliqueConvite,
  conviteUrl,
  type CliqueProdutoDeps,
  type CliqueConviteDeps,
} from "./clique.js";
import { tokenWrapper, verificarToken } from "./token.js";
import type {
  CliquePort,
  ConvitePort,
  CliqueProdutoEvento,
  CliqueConviteEvento,
  WrapperPort,
  WrapperResolvido,
  ConviteResolvido,
  ConviteLinkResolvido,
} from "./tipos.js";

const SEGREDO = "segredo-de-teste-32-bytes-aaaaaa";
const CONTA = "conta-1";
const BATCH = "batch-abc";
const GRUPO = "grupo-xyz";
const T0 = new Date("2026-06-24T12:00:00.000Z");

// ─── fakes em memória ───

function fakeWrappers(rows: WrapperResolvido[]): WrapperPort {
  return {
    async resolver(batchId, grupoId) {
      return (
        rows.find((r) => r.batchId === batchId && r.grupoId === grupoId) ?? null
      );
    },
  };
}

function fakeCliques(): CliquePort & { eventos: CliqueProdutoEvento[] } {
  const eventos: CliqueProdutoEvento[] = [];
  return {
    eventos,
    async gravarProduto(ev) {
      // APPEND-ONLY: sempre push, nunca atualiza/dedup.
      eventos.push(ev);
    },
  };
}

function fakeConvites(opts: {
  link?: ConviteLinkResolvido | null;
  convite?: ConviteResolvido | null;
}): ConvitePort & { eventos: CliqueConviteEvento[] } {
  const eventos: CliqueConviteEvento[] = [];
  return {
    eventos,
    async resolverLink() {
      return opts.link === undefined ? null : opts.link;
    },
    async escolherConvite() {
      return opts.convite ?? null;
    },
    async gravarCaptacao(ev) {
      eventos.push(ev);
    },
  };
}

const wrapperRow: WrapperResolvido = {
  contaId: CONTA,
  batchId: BATCH,
  grupoId: GRUPO,
  destino: "https://shopee.com.br/product/123/456",
};

function depsProduto(over?: Partial<CliqueProdutoDeps>): {
  deps: CliqueProdutoDeps;
  cliques: ReturnType<typeof fakeCliques>;
} {
  const cliques = fakeCliques();
  const deps: CliqueProdutoDeps = {
    wrappers: fakeWrappers([wrapperRow]),
    cliques,
    segredoToken: SEGREDO,
    now: () => T0,
    ...over,
  };
  return { deps, cliques };
}

function tokenValido() {
  return tokenWrapper(SEGREDO, { contaId: CONTA, batchId: BATCH, grupoId: GRUPO });
}

// ───────────────────────────── PRODUTO ─────────────────────────────

describe("registrarCliqueProduto", () => {
  it("clique válido grava 1 evento e 302 pro destino real", async () => {
    const { deps, cliques } = depsProduto();

    const r = await registrarCliqueProduto(deps, {
      batchId: BATCH,
      grupoId: GRUPO,
      token: tokenValido(),
      uaHash: "ua#1",
      ipHash: "ip#1",
    });

    expect(r).toEqual({ tipo: "redirect", location: wrapperRow.destino });
    expect(cliques.eventos).toHaveLength(1);
    expect(cliques.eventos[0]).toMatchObject({
      contaId: CONTA,
      batchId: BATCH,
      grupoId: GRUPO,
      ts: T0,
      uaHash: "ua#1",
      ipHash: "ip#1",
    });
  });

  it("token inválido/forjado → 404 e NÃO grava evento", async () => {
    const { deps, cliques } = depsProduto();

    const r = await registrarCliqueProduto(deps, {
      batchId: BATCH,
      grupoId: GRUPO,
      token: "deadbeefdeadbeefdeadbeefdeadbeef", // forjado
    });

    expect(r).toEqual({ tipo: "nao_encontrado" });
    expect(cliques.eventos).toHaveLength(0);
  });

  it("token de OUTRO par não serve (forja por troca de grupo) → 404", async () => {
    const { deps, cliques } = depsProduto();
    // token legítimo, mas de outro grupo
    const tokenOutroGrupo = tokenWrapper(SEGREDO, {
      contaId: CONTA,
      batchId: BATCH,
      grupoId: "grupo-OUTRO",
    });

    const r = await registrarCliqueProduto(deps, {
      batchId: BATCH,
      grupoId: GRUPO,
      token: tokenOutroGrupo,
    });

    expect(r).toEqual({ tipo: "nao_encontrado" });
    expect(cliques.eventos).toHaveLength(0);
  });

  it("par sem wrapper → 404", async () => {
    const cliques = fakeCliques();
    const deps: CliqueProdutoDeps = {
      wrappers: fakeWrappers([]), // nenhum wrapper
      cliques,
      segredoToken: SEGREDO,
      now: () => T0,
    };

    const r = await registrarCliqueProduto(deps, {
      batchId: BATCH,
      grupoId: GRUPO,
      token: tokenValido(),
    });

    expect(r).toEqual({ tipo: "nao_encontrado" });
    expect(cliques.eventos).toHaveLength(0);
  });

  it("APPEND-ONLY: 2 cliques no mesmo par = 2 eventos", async () => {
    const { deps, cliques } = depsProduto();
    const params = { batchId: BATCH, grupoId: GRUPO, token: tokenValido() };

    await registrarCliqueProduto(deps, params);
    await registrarCliqueProduto(deps, params);

    expect(cliques.eventos).toHaveLength(2);
    // mesmo par nas duas linhas (sem dedup)
    expect(cliques.eventos.map((e) => `${e.batchId}/${e.grupoId}`)).toEqual([
      `${BATCH}/${GRUPO}`,
      `${BATCH}/${GRUPO}`,
    ]);
  });

  it("ua/ip ausentes viram null (não undefined)", async () => {
    const { deps, cliques } = depsProduto();
    await registrarCliqueProduto(deps, {
      batchId: BATCH,
      grupoId: GRUPO,
      token: tokenValido(),
    });
    expect(cliques.eventos[0]).toMatchObject({ uaHash: null, ipHash: null });
  });
});

// ───────────────────────────── CONVITE ─────────────────────────────

const linkRow: ConviteLinkResolvido = {
  contaId: CONTA,
  conviteLinkId: "link-promo",
  origemLabel: "insta",
};

describe("registrarCliqueConvite", () => {
  it("grava captação e 302 pro convite do grupo escolhido", async () => {
    const convites = fakeConvites({
      link: linkRow,
      convite: { grupoId: "g-9", inviteCode: "ABCdef123" },
    });
    const deps: CliqueConviteDeps = {
      convites,
      paginaEspera: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registrarCliqueConvite(deps, {
      conviteLinkId: "link-promo",
      origem: "tiktok",
    });

    expect(r).toEqual({
      tipo: "redirect",
      location: conviteUrl("ABCdef123"),
    });
    expect(convites.eventos).toHaveLength(1);
    expect(convites.eventos[0]).toMatchObject({
      contaId: CONTA,
      conviteLinkId: "link-promo",
      origemLabel: "tiktok", // origem do caminho sobrescreve a label do link
      ts: T0,
      roteadoParaGrupoId: "g-9",
      semGrupoElegivel: false,
    });
  });

  it("usa a label default do link quando a origem do caminho falta", async () => {
    const convites = fakeConvites({
      link: linkRow,
      convite: { grupoId: "g-9", inviteCode: "X" },
    });
    const deps: CliqueConviteDeps = {
      convites,
      paginaEspera: "https://divulga.app/espera",
      now: () => T0,
    };

    await registrarCliqueConvite(deps, { conviteLinkId: "link-promo" });
    expect(convites.eventos[0]).toMatchObject({ origemLabel: "insta" });
  });

  it("sem grupo elegível → evento sem_grupo_elegivel + 302 página de espera", async () => {
    const convites = fakeConvites({ link: linkRow, convite: null });
    const deps: CliqueConviteDeps = {
      convites,
      paginaEspera: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registrarCliqueConvite(deps, {
      conviteLinkId: "link-promo",
      origem: "fb",
    });

    expect(r).toEqual({ tipo: "espera", location: "https://divulga.app/espera" });
    expect(convites.eventos).toHaveLength(1);
    expect(convites.eventos[0]).toMatchObject({
      roteadoParaGrupoId: null,
      semGrupoElegivel: true,
      origemLabel: "fb",
    });
  });

  it("link inexistente → 404 e NÃO grava captação", async () => {
    const convites = fakeConvites({ link: null });
    const deps: CliqueConviteDeps = {
      convites,
      paginaEspera: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registrarCliqueConvite(deps, { conviteLinkId: "sumiu" });

    expect(r).toEqual({ tipo: "nao_encontrado" });
    expect(convites.eventos).toHaveLength(0);
  });

  it("APPEND-ONLY: 2 cliques de convite = 2 eventos", async () => {
    const convites = fakeConvites({
      link: linkRow,
      convite: { grupoId: "g-9", inviteCode: "X" },
    });
    const deps: CliqueConviteDeps = {
      convites,
      paginaEspera: "https://divulga.app/espera",
      now: () => T0,
    };
    await registrarCliqueConvite(deps, { conviteLinkId: "link-promo" });
    await registrarCliqueConvite(deps, { conviteLinkId: "link-promo" });
    expect(convites.eventos).toHaveLength(2);
  });
});

// ───────────────────────────── TOKEN ─────────────────────────────

describe("tokenWrapper / verificarToken", () => {
  const base = { contaId: CONTA, batchId: BATCH, grupoId: GRUPO };

  it("é determinístico", () => {
    expect(tokenWrapper(SEGREDO, base)).toBe(tokenWrapper(SEGREDO, base));
  });

  it("muda por grupo, batch e conta", () => {
    const t = tokenWrapper(SEGREDO, base);
    expect(t).not.toBe(tokenWrapper(SEGREDO, { ...base, grupoId: "g2" }));
    expect(t).not.toBe(tokenWrapper(SEGREDO, { ...base, batchId: "b2" }));
    expect(t).not.toBe(tokenWrapper(SEGREDO, { ...base, contaId: "c2" }));
  });

  it("muda com o segredo", () => {
    expect(tokenWrapper(SEGREDO, base)).not.toBe(tokenWrapper("outro", base));
  });

  it("verificarToken aceita o token correto", () => {
    expect(
      verificarToken(SEGREDO, { ...base, token: tokenWrapper(SEGREDO, base) }),
    ).toBe(true);
  });

  it("verificarToken rejeita lixo/tamanho errado/não-hex sem lançar", () => {
    expect(verificarToken(SEGREDO, { ...base, token: "" })).toBe(false);
    expect(verificarToken(SEGREDO, { ...base, token: "abc" })).toBe(false);
    expect(
      verificarToken(SEGREDO, { ...base, token: "zz".repeat(16) }),
    ).toBe(false); // tamanho certo, não-hex
    expect(
      verificarToken(SEGREDO, { ...base, token: "0".repeat(64) }),
    ).toBe(false); // hex, tamanho errado
  });
});
