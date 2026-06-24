// Os 3 DESFECHOS da resolução — fake + real (sem rede).

import { describe, expect, it } from "vitest";

import { criarFakeShopeeClient } from "./fake-client.js";
import { bodyProductOffer, ENDPOINT_BR, ERRO_RATE_LIMIT } from "./graphql.js";
import { criarRealShopeeClient, type RespostaHttp, type Transporte } from "./real-client.js";
import { TokenBucket } from "./token-bucket.js";

const CONTA = "conta-1";
const LINK_OK = "https://shopee.com.br/product/123/456";

describe("FakeShopeeClient.resolver — 3 desfechos", () => {
  const c = criarFakeShopeeClient();

  it("resolvido: link de produto válido → produto canônico", async () => {
    const d = await c.central.resolver(LINK_OK, CONTA);
    expect(d.tipo).toBe("resolvido");
    if (d.tipo === "resolvido") {
      expect(d.produto.shopId).toBe(123n);
      expect(d.produto.itemId).toBe(456n);
      expect(d.produto.degradado).toBe(false);
      expect(d.produto.nome).toBe("Produto 456");
    }
  });

  it("resolvido (degradado): item fora do programa → card sem nome/preço, segue", async () => {
    const d = await c.central.resolver(`${LINK_OK}#degradado`, CONTA);
    expect(d.tipo).toBe("resolvido");
    if (d.tipo === "resolvido") {
      expect(d.produto.degradado).toBe(true);
      expect(d.produto.nome).toBeNull();
      expect(d.produto.precoMin).toBeNull();
    }
  });

  it("invalido_definitivo: não é produto", async () => {
    const d = await c.central.resolver(`${LINK_OK}#invalido`, CONTA);
    expect(d.tipo).toBe("invalido_definitivo");
  });

  it("invalido_definitivo: link sem par canônico", async () => {
    const d = await c.central.resolver("https://exemplo.com/qualquer", CONTA);
    expect(d.tipo).toBe("invalido_definitivo");
  });

  it("falha_transitoria: timeout/5xx/rede", async () => {
    const d = await c.central.resolver(`${LINK_OK}#transitorio`, CONTA);
    expect(d.tipo).toBe("falha_transitoria");
  });
});

// ── Real client (transporte mock; sem rede) ─────────────────────────────────

function transporteFixo(resp: RespostaHttp): Transporte {
  return async () => resp;
}

function realCom(transporte: Transporte, agoraMs = () => 1_700_000_000_000) {
  return criarRealShopeeClient({
    central: { appId: "CENTRAL", appSecret: "central-secret" },
    transporte,
    tokenBucket: new TokenBucket({
      capacidadeGlobal: 100,
      refillGlobalPorSeg: 100,
      capacidadePorConta: 100,
      refillPorContaPorSeg: 100,
    }),
    dns: async () => ["1.2.3.4"],
    fetchImagem: async () => ({ status: 200 }),
    agoraMs,
  });
}

describe("RealCentral.resolver — 3 desfechos (transporte mock)", () => {
  it("resolvido: productOfferV2 retorna node", async () => {
    const c = realCom(
      transporteFixo({
        status: 200,
        json: {
          data: {
            productOfferV2: {
              nodes: [
                { productName: "Fone XYZ", priceMin: "99.90", imageUrl: "u", commissionRate: "0.07", shopName: "Loja" },
              ],
            },
          },
        },
      }),
    );
    const d = await c.central.resolver(LINK_OK, CONTA);
    expect(d.tipo).toBe("resolvido");
    if (d.tipo === "resolvido") {
      expect(d.produto.nome).toBe("Fone XYZ");
      expect(d.produto.precoMin).toBe(99.9);
      expect(d.produto.comissaoRate).toBe(0.07);
      expect(d.produto.degradado).toBe(false);
    }
  });

  it("resolvido (degradado): productOfferV2 sem node → card só com link", async () => {
    const c = realCom(transporteFixo({ status: 200, json: { data: { productOfferV2: { nodes: [] } } } }));
    const d = await c.central.resolver(LINK_OK, CONTA);
    expect(d.tipo).toBe("resolvido");
    if (d.tipo === "resolvido") expect(d.produto.degradado).toBe(true);
  });

  it("invalido_definitivo: link sem par canônico (não chama rede)", async () => {
    let chamou = false;
    const c = realCom(async () => {
      chamou = true;
      return { status: 200, json: {} };
    });
    const d = await c.central.resolver("https://exemplo.com/x", CONTA);
    expect(d.tipo).toBe("invalido_definitivo");
    expect(chamou).toBe(false);
  });

  it("falha_transitoria: 5xx do Shopee", async () => {
    const c = realCom(transporteFixo({ status: 503, json: {} }));
    const d = await c.central.resolver(LINK_OK, CONTA);
    expect(d.tipo).toBe("falha_transitoria");
  });

  it("falha_transitoria: erro de rede no transporte", async () => {
    const c = realCom(async () => {
      throw new Error("ECONNRESET");
    });
    const d = await c.central.resolver(LINK_OK, CONTA);
    expect(d.tipo).toBe("falha_transitoria");
  });

  it("10030 esgotado na central → degrada pra resolvido (nunca aborta)", async () => {
    const c = criarRealShopeeClient({
      central: { appId: "CENTRAL", appSecret: "s" },
      transporte: transporteFixo({
        status: 200,
        json: { errors: [{ message: "rate", extensions: { code: ERRO_RATE_LIMIT } }] },
      }),
      tokenBucket: new TokenBucket({
        capacidadeGlobal: 100, refillGlobalPorSeg: 100, capacidadePorConta: 100, refillPorContaPorSeg: 100,
      }),
      dns: async () => ["1.2.3.4"],
      fetchImagem: async () => ({ status: 200 }),
      backoff: { tentativas: 2, baseMs: 1, sleep: async () => {} },
    });
    const d = await c.central.resolver(LINK_OK, CONTA);
    expect(d.tipo).toBe("resolvido");
    if (d.tipo === "resolvido") expect(d.produto.degradado).toBe(true);
  });

  it("payload assinado é o body productOfferV2 (id inline)", async () => {
    let enviado = "";
    const c = realCom(async (_e, _h, payload) => {
      enviado = payload;
      return { status: 200, json: { data: { productOfferV2: { nodes: [] } } } };
    });
    await c.central.resolver(LINK_OK, CONTA);
    expect(enviado).toBe(bodyProductOffer({ shopId: 123n, itemId: 456n }));
    expect(enviado).toContain("itemId:456");
    expect(enviado).toContain("shopId:123");
  });

  it("usa o ENDPOINT_BR", async () => {
    let endpoint = "";
    const c = realCom(async (e) => {
      endpoint = e;
      return { status: 200, json: { data: { productOfferV2: { nodes: [] } } } };
    });
    await c.central.resolver(LINK_OK, CONTA);
    expect(endpoint).toBe(ENDPOINT_BR);
  });
});
