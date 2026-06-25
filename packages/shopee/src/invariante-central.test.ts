// INVARIANTE: a chave CENTRAL nunca gera link de afiliado.
//
// "Separação física de capacidades" — não é convenção, é impossibilidade. O
// teste PROVA que:
//  1. O cliente central NÃO tem o método `gerarLinkAfiliado` (capacidade física
//     ausente) — `central.geraLink === false` é o discriminador.
//  2. O material da chave central NUNCA é injetado num caminho que chame
//     generateShortLink: o único portador é o cliente `conta`, que assina com as
//     chaves DA CONTA (appId diferente do central no payload assinado).
//  3. Sem chaves de conta, a fachada NÃO expõe `conta` → conversão impossível.

import { describe, expect, it } from "vitest";

import { computeSignature } from "./assinatura.js";
import { ENDPOINT_BR } from "./graphql.js";
import { createRealShopeeClient, type HttpResponse, type Transport } from "./real-client.js";
import { TokenBucket } from "./token-bucket.js";

function tb() {
  return new TokenBucket({
    globalCapacity: 100, globalRefillPerSec: 100, perAccountCapacity: 100, perAccountRefillPerSec: 100,
  });
}

describe("INVARIANTE chave central nunca gera link", () => {
  it("o cliente central não expõe gerarLinkAfiliado (capacidade física ausente)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "active",
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    // TS: `central` não tem o método; runtime: prova que é undefined.
    expect((c.central as unknown as { generateAffiliateLink?: unknown }).generateAffiliateLink).toBeUndefined();
    expect(c.central.generatesLink).toBe(false);
  });

  it("só o cliente da conta gera link (geraLink === true)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "active",
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    expect(c.account).toBeDefined();
    expect(c.account!.generatesLink).toBe(true);
  });

  it("sem chaves de conta, a fachada NÃO expõe conversão (link genérico)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    expect(c.account).toBeUndefined();
  });

  it("PROVA: generateShortLink só é chamado com a assinatura das chaves da CONTA, nunca da central", async () => {
    const CENTRAL = { appId: "CENTRAL_APP", appSecret: "central-secret" };
    const ACCOUNT = { appId: "CONTA_APP", appSecret: "conta-secret" };

    // Capturamos TODAS as chamadas ao transporte e o Authorization header.
    const chamadas: Array<{ payload: string; auth: string }> = [];
    const transport: Transport = async (_e, headers, payload) => {
      chamadas.push({ payload, auth: headers.Authorization ?? "" });
      if (payload.includes("generateShortLink")) {
        return { status: 200, json: { data: { generateShortLink: { shortLink: "https://s.shopee.com.br/abc" } } } } as HttpResponse;
      }
      return { status: 200, json: { data: { productOfferV2: { nodes: [] } } } } as HttpResponse;
    };

    const c = createRealShopeeClient({
      central: CENTRAL,
      accountKeys: ACCOUNT,
      accountKeysState: "active",
      transport,
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
      nowMs: () => 1_700_000_000_000,
    });

    // central resolve (productOfferV2) — assina com CENTRAL.
    await c.central.resolve("https://shopee.com.br/product/9/9", "conta-1");
    // conta converte (generateShortLink) — assina com CONTA.
    await c.account!.generateAffiliateLink({ shopId: 9n, itemId: 9n }, { campaign: "camp", group: "grp" });

    const ts = Math.floor(1_700_000_000_000 / 1000);

    const offer = chamadas.find((x) => x.payload.includes("productOfferV2"))!;
    const short = chamadas.find((x) => x.payload.includes("generateShortLink"))!;

    // O productOfferV2 foi assinado pela CENTRAL.
    expect(offer.auth).toContain(`Credential=${CENTRAL.appId}`);
    expect(offer.auth).toContain(computeSignature(CENTRAL, ts, offer.payload));

    // O generateShortLink foi assinado pelas chaves DA CONTA — JAMAIS pela central.
    expect(short.auth).toContain(`Credential=${ACCOUNT.appId}`);
    expect(short.auth).toContain(computeSignature(ACCOUNT, ts, short.payload));

    // PROVA NEGATIVA: a assinatura da central NÃO bate no payload de generateShortLink.
    expect(short.auth).not.toContain(`Credential=${CENTRAL.appId}`);
    expect(short.auth).not.toContain(computeSignature(CENTRAL, ts, short.payload));

    // E nenhuma chamada que use o material da central carregou generateShortLink.
    const centralChamouShortLink = chamadas.some(
      (x) => x.payload.includes("generateShortLink") && x.auth.includes(`Credential=${CENTRAL.appId}`),
    );
    expect(centralChamouShortLink).toBe(false);
  });

  it("chaves de conta NÃO ativas → fachada não expõe conversão (pausa+notifica, nunca genérico em silêncio)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "invalid",
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    expect(c.account).toBeUndefined();
  });

  it("endpoint é sempre o BR", async () => {
    const eps: string[] = [];
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "active",
      transport: async (e, _h, payload) => {
        eps.push(e);
        return payload.includes("generateShortLink")
          ? { status: 200, json: { data: { generateShortLink: { shortLink: "https://s.shopee.com.br/z" } } } }
          : { status: 200, json: { data: { productOfferV2: { nodes: [] } } } };
      },
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    await c.central.resolve("https://shopee.com.br/product/1/2", "conta-1");
    await c.account!.generateAffiliateLink({ shopId: 1n, itemId: 2n }, { campaign: "a", group: "b" });
    expect(eps.every((e) => e === ENDPOINT_BR)).toBe(true);
  });
});
