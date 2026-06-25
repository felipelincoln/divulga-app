// Fábrica REAL-ONLY do ShopeeClient a partir do ambiente.
//
// O produto NUNCA usa fake: este é o ÚNICO ponto de construção do cliente Shopee
// em runtime (api/workers). Lê a chave CENTRAL (só-leitura) do ambiente e pluga
// o I/O de rede REAL (fetch nativo + node:dns) nos limites injetáveis do
// `criarRealShopeeClient`. As chaves DA CONTA (que geram link de afiliado) são
// opcionais e injetadas por chamada quando a conta as cadastra — aqui montamos a
// fachada central que sempre existe.

import { createRealShopeeClient } from "./real-client.js";
import type { RealClientDeps } from "./real-client.js";
import type { ShopeeClient } from "./client.js";
import type { CentralKey, AccountKeys } from "./types.js";
import { TokenBucket } from "./token-bucket.js";
import {
  transportFetch,
  dnsResolverNode,
  secureImageFetcher,
  secureShortlinkResolver,
} from "./network.js";

/** Lê a chave CENTRAL (só-leitura) do ambiente. Lança se ausente — real-only. */
export function centralKeyFromEnv(env: NodeJS.ProcessEnv = process.env): CentralKey {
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
export function defaultCentralTokenBucket(): TokenBucket {
  return new TokenBucket({
    globalCapacity: 20,
    globalRefillPerSec: 10,
    perAccountCapacity: 5,
    perAccountRefillPerSec: 2,
  });
}

export interface CreateShopeeFromEnvOpts {
  /** Chaves DA CONTA (habilita conversão de afiliado) — opcional. */
  accountKeys?: AccountKeys;
  accountKeysState?: RealClientDeps["accountKeysState"];
  /** Permite injetar env/token-bucket em teste; default = process.env + padrão. */
  env?: NodeJS.ProcessEnv;
  tokenBucket?: TokenBucket;
}

/**
 * Constrói o ShopeeClient REAL a partir do ambiente. SEMPRE real — não há
 * caminho fake. A central (só-leitura) vem do env; o I/O de rede é o real
 * (transporteFetch + node:dns + anti-SSRF).
 */
export function createShopeeFromEnv(opts: CreateShopeeFromEnvOpts = {}): ShopeeClient {
  const env = opts.env ?? process.env;
  return createRealShopeeClient({
    central: centralKeyFromEnv(env),
    accountKeys: opts.accountKeys,
    accountKeysState: opts.accountKeysState,
    transport: transportFetch(),
    tokenBucket: opts.tokenBucket ?? defaultCentralTokenBucket(),
    dns: dnsResolverNode,
    fetchImage: secureImageFetcher,
    resolveShortlink: secureShortlinkResolver(dnsResolverNode),
  });
}
