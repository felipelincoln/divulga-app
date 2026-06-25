// REAL-ONLY ShopeeClient factory from the environment.
//
// The product NEVER uses a fake: this is the ONLY construction point of the
// Shopee client at runtime (api/workers). Reads the CENTRAL key (read-only) from
// the environment and plugs the REAL network I/O (native fetch + node:dns) into
// the injectable boundaries of `createRealShopeeClient`. The ACCOUNT keys (which
// generate the affiliate link) are optional and injected per call when the
// account registers them — here we assemble the central facade that always exists.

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

/** Reads the CENTRAL key (read-only) from the environment. Throws if absent — real-only. */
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

/** Default central-key token-bucket (global + per-account cap). */
export function defaultCentralTokenBucket(): TokenBucket {
  return new TokenBucket({
    globalCapacity: 20,
    globalRefillPerSec: 10,
    perAccountCapacity: 5,
    perAccountRefillPerSec: 2,
  });
}

export interface CreateShopeeFromEnvOpts {
  /** ACCOUNT keys (enables affiliate conversion) — optional. */
  accountKeys?: AccountKeys;
  accountKeysState?: RealClientDeps["accountKeysState"];
  /** Allows injecting env/token-bucket in tests; default = process.env + default. */
  env?: NodeJS.ProcessEnv;
  tokenBucket?: TokenBucket;
}

/**
 * Builds the REAL ShopeeClient from the environment. ALWAYS real — there is no
 * fake path. The central (read-only) comes from the env; the network I/O is the
 * real one (transportFetch + node:dns + anti-SSRF).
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
