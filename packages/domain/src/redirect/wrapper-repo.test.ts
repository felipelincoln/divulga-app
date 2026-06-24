// REDIRECT — testes do get-or-create do redirect_wrapper. PUROS (store em memória).
//
// Cobertura:
//  - cria 1 wrapper na 1ª chamada e devolve URL /r/:batch/:grupo/:token assinada
//  - get-or-create: 2ª chamada do mesmo par NÃO recria (1 só wrapper, mesmo id)
//  - destino é o link real persistido; a 2ª chamada mantém o destino original
//  - a URL embute o token determinístico (verificável pelo segredo)
//  - pares distintos → wrappers distintos

import { describe, expect, it } from "vitest";

import {
  obterOuCriarWrapper,
  type WrapperRepoDeps,
  type WrapperRow,
  type WrapperStore,
} from "./wrapper-repo.js";
import { verificarToken } from "./token.js";

const SEGREDO = "segredo-de-teste-32-bytes-aaaaaa";
const BASE = "https://r.divulga.app";
const CONTA = "conta-1";

/** Store em memória que respeita a UNIQUE (batch_id, grupo_id) do schema. */
function memStore(): WrapperStore & { rows: WrapperRow[] } {
  const rows: WrapperRow[] = [];
  return {
    rows,
    async buscar(batchId, grupoId) {
      return (
        rows.find((r) => r.batchId === batchId && r.grupoId === grupoId) ?? null
      );
    },
    async inserir(row) {
      // ON CONFLICT (batch_id, grupo_id) DO NOTHING → retorna o existente.
      const existente = rows.find(
        (r) => r.batchId === row.batchId && r.grupoId === row.grupoId,
      );
      if (existente) return existente;
      rows.push(row);
      return row;
    },
  };
}

function deps(store: WrapperStore): WrapperRepoDeps {
  let n = 0;
  return {
    store,
    segredoToken: SEGREDO,
    baseUrl: BASE,
    gerarSlug: () => `slug-${++n}`,
  };
}

const p = {
  contaId: CONTA,
  batchId: "batch-1",
  grupoId: "grupo-1",
  destino: "https://shopee.com.br/product/1/2",
};

describe("obterOuCriarWrapper", () => {
  it("cria o wrapper e devolve URL /r/:batch/:grupo/:token assinada", async () => {
    const store = memStore();
    const w = await obterOuCriarWrapper(deps(store), p);

    expect(store.rows).toHaveLength(1);
    expect(w.id).toBe("slug-1");
    expect(w.destino).toBe(p.destino);
    expect(w.url).toMatch(/^https:\/\/r\.divulga\.app\/r\/batch-1\/grupo-1\/[0-9a-f]{32}$/);
  });

  it("URL embute token verificável pelo segredo", async () => {
    const store = memStore();
    const w = await obterOuCriarWrapper(deps(store), p);
    const token = w.url.split("/").pop()!;
    expect(
      verificarToken(SEGREDO, {
        contaId: CONTA,
        batchId: p.batchId,
        grupoId: p.grupoId,
        token,
      }),
    ).toBe(true);
  });

  it("get-or-create: 2ª chamada do mesmo par NÃO recria (1 wrapper, mesmo id)", async () => {
    const store = memStore();
    const d = deps(store);
    const w1 = await obterOuCriarWrapper(d, p);
    const w2 = await obterOuCriarWrapper(d, { ...p, destino: "https://OUTRO" });

    expect(store.rows).toHaveLength(1);
    expect(w2.id).toBe(w1.id);
    // destino original preservado (link já postado é estável)
    expect(w2.destino).toBe(p.destino);
    expect(w2.url).toBe(w1.url);
  });

  it("pares distintos → wrappers distintos", async () => {
    const store = memStore();
    const d = deps(store);
    const a = await obterOuCriarWrapper(d, p);
    const b = await obterOuCriarWrapper(d, { ...p, grupoId: "grupo-2" });

    expect(store.rows).toHaveLength(2);
    expect(a.id).not.toBe(b.id);
    expect(a.url).not.toBe(b.url);
  });
});
