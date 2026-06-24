// Fábrica REAL-ONLY do ShopeeClient a partir do ambiente.
//
// O produto NUNCA usa fake: este é o ÚNICO ponto de construção do cliente Shopee
// em runtime (api/workers). Lê a chave CENTRAL (só-leitura) do ambiente e pluga
// o I/O de rede REAL (fetch nativo + node:dns) nos limites injetáveis do
// `criarRealShopeeClient`. As chaves DA CONTA (que geram link de afiliado) são
// opcionais e injetadas por chamada quando a conta as cadastra — aqui montamos a
// fachada central que sempre existe.

import { criarRealShopeeClient } from "./real-client.js";
import type { RealClientDeps } from "./real-client.js";
import type { ShopeeClient } from "./client.js";
import type { ChaveCentral, ChavesConta } from "./types.js";
import { TokenBucket } from "./token-bucket.js";
import {
  transporteFetch,
  dnsResolverNode,
  fetcherImagemSeguro,
  resolvedorEncurtadoSeguro,
} from "./rede.js";

/** Lê a chave CENTRAL (só-leitura) do ambiente. Lança se ausente — real-only. */
export function chaveCentralDoEnv(env: NodeJS.ProcessEnv = process.env): ChaveCentral {
  const appId = env.SHOPEE_CENTRAL_APP_ID;
  const appSecret = env.SHOPEE_CENTRAL_APP_SECRET;
  if (!appId || !appSecret) {
    throw new Error(
      "Shopee REAL-ONLY: defina SHOPEE_CENTRAL_APP_ID e SHOPEE_CENTRAL_APP_SECRET",
    );
  }
  return { appId, appSecret };
}

/** Token-bucket default da chave central (teto global + por conta). */
export function tokenBucketCentralPadrao(): TokenBucket {
  return new TokenBucket({
    capacidadeGlobal: 20,
    refillGlobalPorSeg: 10,
    capacidadePorConta: 5,
    refillPorContaPorSeg: 2,
  });
}

export interface CriarShopeeDoEnvOpts {
  /** Chaves DA CONTA (habilita conversão de afiliado) — opcional. */
  chavesConta?: ChavesConta;
  estadoChavesConta?: RealClientDeps["estadoChavesConta"];
  /** Permite injetar env/token-bucket em teste; default = process.env + padrão. */
  env?: NodeJS.ProcessEnv;
  tokenBucket?: TokenBucket;
}

/**
 * Constrói o ShopeeClient REAL a partir do ambiente. SEMPRE real — não há
 * caminho fake. A central (só-leitura) vem do env; o I/O de rede é o real
 * (transporteFetch + node:dns + anti-SSRF).
 */
export function criarShopeeDoEnv(opts: CriarShopeeDoEnvOpts = {}): ShopeeClient {
  const env = opts.env ?? process.env;
  return criarRealShopeeClient({
    central: chaveCentralDoEnv(env),
    chavesConta: opts.chavesConta,
    estadoChavesConta: opts.estadoChavesConta,
    transporte: transporteFetch(),
    tokenBucket: opts.tokenBucket ?? tokenBucketCentralPadrao(),
    dns: dnsResolverNode,
    fetchImagem: fetcherImagemSeguro,
    resolverEncurtado: resolvedorEncurtadoSeguro(dnsResolverNode),
  });
}
