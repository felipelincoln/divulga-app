// REDIRECT — testes da lógica de clique. PUROS: chamam os handlers com fakes em
// memória, sem subir Fastify nem tocar Postgres.
//
// Cobertura:
//  - produto: clique (por slug) grava 1 evento + 302 pro destino real
//  - produto: slug sem wrapper → 404 (e NÃO grava evento)
//  - produto: APPEND-ONLY — 2 cliques = 2 eventos (nunca dedup)
//  - convite: grava captação + 302 pro convite do grupo escolhido
//  - convite: sem grupo elegível → evento sem_grupo_elegivel + 302 página espera
//  - convite: link inexistente → 404

import { describe, expect, it } from "vitest";

import {
  registrarCliqueProduto,
  registrarCliqueConvite,
  conviteUrl,
  type CliqueProdutoDeps,
  type CliqueConviteDeps,
} from "./clique.js";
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

const CONTA = "conta-1";
const BATCH = "batch-abc";
const GRUPO = "grupo-xyz";
const SLUG = "aB3kZ9pQx"; // slug curto da rota /r/:slug
const T0 = new Date("2026-06-24T12:00:00.000Z");

// ─── fakes em memória ───

/** Mapa slug → wrapper resolvido (a resolução pública é pelo slug = id). */
function fakeWrappers(bySlug: Record<string, WrapperResolvido>): WrapperPort {
  return {
    async resolver(slug) {
      return bySlug[slug] ?? null;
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
    wrappers: fakeWrappers({ [SLUG]: wrapperRow }),
    cliques,
    now: () => T0,
    ...over,
  };
  return { deps, cliques };
}

// ───────────────────────────── PRODUTO ─────────────────────────────

describe("registrarCliqueProduto", () => {
  it("clique válido (por slug) grava 1 evento e 302 pro destino real", async () => {
    const { deps, cliques } = depsProduto();

    const r = await registrarCliqueProduto(deps, {
      slug: SLUG,
      uaHash: "ua#1",
      ipHash: "ip#1",
    });

    expect(r).toEqual({ tipo: "redirect", location: wrapperRow.destino });
    expect(cliques.eventos).toHaveLength(1);
    // a atribuição usa o par (batch,grupo) do PRÓPRIO wrapper resolvido pelo slug.
    expect(cliques.eventos[0]).toMatchObject({
      contaId: CONTA,
      batchId: BATCH,
      grupoId: GRUPO,
      ts: T0,
      uaHash: "ua#1",
      ipHash: "ip#1",
    });
  });

  it("slug inexistente/forjado → 404 e NÃO grava evento", async () => {
    const { deps, cliques } = depsProduto();

    const r = await registrarCliqueProduto(deps, { slug: "naoExiste9" });

    expect(r).toEqual({ tipo: "nao_encontrado" });
    expect(cliques.eventos).toHaveLength(0);
  });

  it("APPEND-ONLY: 2 cliques no mesmo slug = 2 eventos", async () => {
    const { deps, cliques } = depsProduto();
    const params = { slug: SLUG };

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
    await registrarCliqueProduto(deps, { slug: SLUG });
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
