// REDIRECT — testes do get-or-create do redirect_wrapper. PUROS (store em memória).
//
// Cobertura:
//  - cria 1 wrapper na 1ª chamada e devolve URL curta /r/:slug (slug = id)
//  - get-or-create: 2ª chamada do mesmo par NÃO recria (1 só wrapper, mesmo id)
//  - destino é o link real persistido; a 2ª chamada mantém o destino original
//  - a URL é UM segmento = o slug/id (sem token HMAC no caminho)
//  - pares distintos → wrappers distintos
//  - gerarSlugCurto: base62 inadivinhável, curto, sem colisão em massa

import { describe, expect, it } from "vitest";

import {
  obterOuCriarWrapper,
  gerarSlugCurto,
  type WrapperRepoDeps,
  type WrapperRow,
  type WrapperStore,
} from "./wrapper-repo.js";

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
  it("cria o wrapper e devolve URL curta /r/:slug (slug = id)", async () => {
    const store = memStore();
    const w = await obterOuCriarWrapper(deps(store), p);

    expect(store.rows).toHaveLength(1);
    expect(w.id).toBe("slug-1");
    expect(w.destino).toBe(p.destino);
    // UM segmento = o slug; sem batch/grupo/token no caminho.
    expect(w.url).toBe("https://r.divulga.app/r/slug-1");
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

describe("gerarSlugCurto", () => {
  it("gera slug curto base62 (~9-11 chars), inadivinhável", () => {
    const s = gerarSlugCurto();
    expect(s).toMatch(/^[0-9A-Za-z]+$/);
    expect(s.length).toBeGreaterThanOrEqual(8);
    expect(s.length).toBeLessThanOrEqual(11);
  });

  it("sem colisão em massa (10k slugs únicos)", () => {
    const set = new Set<string>();
    for (let i = 0; i < 10_000; i++) set.add(gerarSlugCurto());
    expect(set.size).toBe(10_000);
  });
});
