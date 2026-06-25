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
  registerProductClick,
  registerInviteClick,
  inviteUrl,
  type ProductClickDeps,
  type InviteClickDeps,
} from "./clique.js";
import type {
  ClickPort,
  InvitePort,
  ProductClickEvent,
  InviteClickEvent,
  WrapperPort,
  ResolvedWrapper,
  ResolvedInvite,
  ResolvedInviteLink,
} from "./tipos.js";

const ACCOUNT = "conta-1";
const BATCH = "batch-abc";
const GRUPO = "grupo-xyz";
const SLUG = "aB3kZ9pQx"; // slug curto da rota /r/:slug
const T0 = new Date("2026-06-24T12:00:00.000Z");

// ─── fakes em memória ───

/** Mapa slug → wrapper resolvido (a resolução pública é pelo slug = id). */
function fakeWrappers(bySlug: Record<string, ResolvedWrapper>): WrapperPort {
  return {
    async resolve(slug) {
      return bySlug[slug] ?? null;
    },
  };
}

function fakeCliques(): ClickPort & { eventos: ProductClickEvent[] } {
  const eventos: ProductClickEvent[] = [];
  return {
    eventos,
    async saveProduct(ev) {
      // APPEND-ONLY: sempre push, nunca atualiza/dedup.
      eventos.push(ev);
    },
  };
}

function fakeConvites(opts: {
  link?: ResolvedInviteLink | null;
  convite?: ResolvedInvite | null;
}): InvitePort & { eventos: InviteClickEvent[] } {
  const eventos: InviteClickEvent[] = [];
  return {
    eventos,
    async resolveLink() {
      return opts.link === undefined ? null : opts.link;
    },
    async chooseInvite() {
      return opts.convite ?? null;
    },
    async saveCapture(ev) {
      eventos.push(ev);
    },
  };
}

const wrapperRow: ResolvedWrapper = {
  accountId: ACCOUNT,
  batchId: BATCH,
  groupId: GRUPO,
  destination: "https://shopee.com.br/product/123/456",
};

function depsProduto(over?: Partial<ProductClickDeps>): {
  deps: ProductClickDeps;
  clicks: ReturnType<typeof fakeCliques>;
} {
  const clicks = fakeCliques();
  const deps: ProductClickDeps = {
    wrappers: fakeWrappers({ [SLUG]: wrapperRow }),
    clicks,
    now: () => T0,
    ...over,
  };
  return { deps, clicks };
}

// ───────────────────────────── PRODUTO ─────────────────────────────

describe("registrarCliqueProduto", () => {
  it("clique válido (por slug) grava 1 evento e 302 pro destino real", async () => {
    const { deps, clicks } = depsProduto();

    const r = await registerProductClick(deps, {
      slug: SLUG,
      uaHash: "ua#1",
      ipHash: "ip#1",
    });

    expect(r).toEqual({ type: "redirect", location: wrapperRow.destination });
    expect(clicks.eventos).toHaveLength(1);
    // a atribuição usa o par (batch,grupo) do PRÓPRIO wrapper resolvido pelo slug.
    expect(clicks.eventos[0]).toMatchObject({
      accountId: ACCOUNT,
      batchId: BATCH,
      groupId: GRUPO,
      ts: T0,
      uaHash: "ua#1",
      ipHash: "ip#1",
    });
  });

  it("slug inexistente/forjado → 404 e NÃO grava evento", async () => {
    const { deps, clicks } = depsProduto();

    const r = await registerProductClick(deps, { slug: "naoExiste9" });

    expect(r).toEqual({ type: "nao_encontrado" });
    expect(clicks.eventos).toHaveLength(0);
  });

  it("APPEND-ONLY: 2 cliques no mesmo slug = 2 eventos", async () => {
    const { deps, clicks } = depsProduto();
    const params = { slug: SLUG };

    await registerProductClick(deps, params);
    await registerProductClick(deps, params);

    expect(clicks.eventos).toHaveLength(2);
    // mesmo par nas duas linhas (sem dedup)
    expect(clicks.eventos.map((e) => `${e.batchId}/${e.groupId}`)).toEqual([
      `${BATCH}/${GRUPO}`,
      `${BATCH}/${GRUPO}`,
    ]);
  });

  it("ua/ip ausentes viram null (não undefined)", async () => {
    const { deps, clicks } = depsProduto();
    await registerProductClick(deps, { slug: SLUG });
    expect(clicks.eventos[0]).toMatchObject({ uaHash: null, ipHash: null });
  });
});

// ───────────────────────────── CONVITE ─────────────────────────────

const linkRow: ResolvedInviteLink = {
  accountId: ACCOUNT,
  inviteLinkId: "link-promo",
  sourceLabel: "insta",
};

describe("registrarCliqueConvite", () => {
  it("grava captação e 302 pro convite do grupo escolhido", async () => {
    const invites = fakeConvites({
      link: linkRow,
      convite: { groupId: "g-9", inviteCode: "ABCdef123" },
    });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registerInviteClick(deps, {
      inviteLinkId: "link-promo",
      source: "tiktok",
    });

    expect(r).toEqual({
      type: "redirect",
      location: inviteUrl("ABCdef123"),
    });
    expect(invites.eventos).toHaveLength(1);
    expect(invites.eventos[0]).toMatchObject({
      accountId: ACCOUNT,
      inviteLinkId: "link-promo",
      sourceLabel: "tiktok", // origem do caminho sobrescreve a label do link
      ts: T0,
      routedToGroupId: "g-9",
      noEligibleGroup: false,
    });
  });

  it("usa a label default do link quando a origem do caminho falta", async () => {
    const invites = fakeConvites({
      link: linkRow,
      convite: { groupId: "g-9", inviteCode: "X" },
    });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    await registerInviteClick(deps, { inviteLinkId: "link-promo" });
    expect(invites.eventos[0]).toMatchObject({ sourceLabel: "insta" });
  });

  it("sem grupo elegível → evento sem_grupo_elegivel + 302 página de espera", async () => {
    const invites = fakeConvites({ link: linkRow, convite: null });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registerInviteClick(deps, {
      inviteLinkId: "link-promo",
      source: "fb",
    });

    expect(r).toEqual({ type: "espera", location: "https://divulga.app/espera" });
    expect(invites.eventos).toHaveLength(1);
    expect(invites.eventos[0]).toMatchObject({
      routedToGroupId: null,
      noEligibleGroup: true,
      sourceLabel: "fb",
    });
  });

  it("link inexistente → 404 e NÃO grava captação", async () => {
    const invites = fakeConvites({ link: null });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };

    const r = await registerInviteClick(deps, { inviteLinkId: "sumiu" });

    expect(r).toEqual({ type: "nao_encontrado" });
    expect(invites.eventos).toHaveLength(0);
  });

  it("APPEND-ONLY: 2 cliques de convite = 2 eventos", async () => {
    const invites = fakeConvites({
      link: linkRow,
      convite: { groupId: "g-9", inviteCode: "X" },
    });
    const deps: InviteClickDeps = {
      invites,
      waitPage: "https://divulga.app/espera",
      now: () => T0,
    };
    await registerInviteClick(deps, { inviteLinkId: "link-promo" });
    await registerInviteClick(deps, { inviteLinkId: "link-promo" });
    expect(invites.eventos).toHaveLength(2);
  });
});
