// FakeShopeeClient — dev/testes. Resolve deterministicamente, sem rede.
//
// Comportamento (espelha os contratos do cliente real, sem I/O):
//  - resolver(link): determinístico por INPUT. Simula os 3 desfechos por
//    marcador no link: "#invalido" → invalido_definitivo; "#transitorio" →
//    falha_transitoria; "#degradado" → resolvido mas degradado (sem nome/preço);
//    caso contrário → resolvido com um produto fictício derivado do (shop,item).
//  - gerarLinkAfiliado: SÓ existe quando há chaves (cliente `conta`). Gera um
//    short-link fake determinístico com os subIds embutidos. Valida os subIds
//    (alfanum, sem `-`/`_`).
//  - buscarThumbnail: devolve um JPEG fake 600×600 válido (passa na validação).
//
// A separação física é a MESMA do real: `central.geraLink === false` e só o
// `conta` tem `gerarLinkAfiliado`.

import type { ThumbnailSegura } from "./anti-ssrf.js";
import type { ClienteCentral, ClienteConta, ShopeeClient } from "./client.js";
import { assertSubIdValido, ShopeeError } from "./types.js";
import type {
  ChavesConta,
  DesfechoResolucao,
  ParCanonico,
  ProdutoCanonico,
  SubIds,
} from "./types.js";
import { ehEncurtado, extrairParCanonico, reconstruirLinkProduto } from "./url.js";

/** JPEG mínimo VÁLIDO 1×1 (header SOF0 com dims plantadas) p/ thumbnail fake. */
function jpegFake(width: number, height: number): Buffer {
  // SOI + APP0(JFIF) + SOF0 (com width/height) + EOI. Suficiente pra lerDimensoes.
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), // SOI
    Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]), // APP0
    sof0,
    Buffer.from([0xff, 0xd9]), // EOI
  ]);
}

class FakeCentral implements ClienteCentral {
  readonly geraLink = false as const;

  async resolver(linkCru: string, _contaId: string): Promise<DesfechoResolucao> {
    if (linkCru.includes("#transitorio")) {
      return { tipo: "falha_transitoria", motivo: "fake: timeout simulado" };
    }
    if (linkCru.includes("#invalido")) {
      return { tipo: "invalido_definitivo", motivo: "fake: não é produto" };
    }

    // Link encurtado fake: aceita um par embutido em query (?shop=&item=).
    let par: ParCanonico | null = extrairParCanonico(linkCru);
    if (!par && ehEncurtado(linkCru)) {
      par = parDaQuery(linkCru);
    }
    if (!par) {
      return { tipo: "invalido_definitivo", motivo: "fake: par canônico não extraível" };
    }

    const degradado = linkCru.includes("#degradado");
    const produto: ProdutoCanonico = degradado
      ? {
          shopId: par.shopId,
          itemId: par.itemId,
          nome: null,
          precoMin: null,
          imagemUrl: null,
          comissaoRate: null,
          shopName: null,
          degradado: true,
        }
      : {
          shopId: par.shopId,
          itemId: par.itemId,
          nome: `Produto ${par.itemId}`,
          precoMin: Number((Number(par.itemId % 10000n) / 100 + 9.9).toFixed(2)),
          imagemUrl: `https://down-br.img.susercontent.com/file/${par.shopId}_${par.itemId}.jpg`,
          comissaoRate: 0.05,
          shopName: `Loja ${par.shopId}`,
          degradado: false,
        };

    return { tipo: "resolvido", produto };
  }

  async buscarThumbnail(_imagemUrl: string): Promise<ThumbnailSegura> {
    const jpeg = jpegFake(600, 600);
    return { bytes: jpeg.length, width: 600, height: 600, contentType: "image/jpeg", jpeg };
  }
}

class FakeConta implements ClienteConta {
  readonly geraLink = true as const;
  constructor(private readonly chaves: ChavesConta) {}

  async gerarLinkAfiliado(produto: ParCanonico, subIds: SubIds): Promise<string> {
    assertSubIdValido(subIds.campanha, "campanha (subId1)");
    assertSubIdValido(subIds.grupo, "grupo (subId2)");
    const base = reconstruirLinkProduto(produto);
    // short-link fake determinístico: embute o appId + subIds (utmContent = c-g).
    const code = `${this.chaves.appId}${subIds.campanha}${subIds.grupo}`.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
    void base; // o link genérico seria o originUrl da chamada real
    return `https://s.shopee.com.br/${code}`;
  }
}

function parDaQuery(url: string): ParCanonico | null {
  try {
    const u = new URL(url);
    const shop = u.searchParams.get("shop");
    const item = u.searchParams.get("item");
    if (shop && item && /^\d+$/.test(shop) && /^\d+$/.test(item)) {
      return { shopId: BigInt(shop), itemId: BigInt(item) };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Constrói o FakeShopeeClient. Passe `chaves` pra habilitar a conversão de
 * afiliado (cliente `conta`); sem chaves → só `central` (link genérico).
 */
export function criarFakeShopeeClient(opts: { chaves?: ChavesConta } = {}): ShopeeClient {
  const central = new FakeCentral();
  const client: ShopeeClient = {
    kind: "fake",
    central,
    ...(opts.chaves ? { conta: new FakeConta(opts.chaves) } : {}),
  };
  // Guarda extra: a central NUNCA gera link (não existe método; o flag prova).
  if ((central as unknown as { geraLink: boolean }).geraLink !== false) {
    throw new ShopeeError("central_nao_gera_link", "invariante violada: central.geraLink !== false");
  }
  return client;
}
