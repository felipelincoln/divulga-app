// Edge: the ACCOUNT's Shopee keys — decrypts the appSecret (in memory) and builds
// the REAL ShopeeClient already with the account's keys injected.
//
// The decryption lives HERE (api/workers edge, which already import @divulga/crypto)
// and NOT in @divulga/shopee — inverting the dep direction (shopee→crypto) is
// forbidden. The plaintext result is passed to `createShopeeFromEnv({accountKeys,
// state})`, which already accepts these params. (integracao-shopee §Segredos
// "decifrado só no worker de assinatura, em memória, nunca persistido decifrado".)
//
// MEMOIZES the ShopeeClient per accountId (short TTL) to avoid decrypting+building
// on every link/message; `invalidateShopeeAccount` clears the cache (called by the
// health-check when the key state changes).

import { prisma, withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import { decrypt, keyProviderFromEnv } from "@divulga/crypto";
import type { EncryptedBlob } from "@divulga/crypto";
import { createShopeeFromEnv } from "@divulga/shopee";
import type { AccountKeys, ShopeeClient } from "@divulga/shopee";

/** Lifecycle state of the account's Shopee key (mirrors ChaveShopeeEstado). */
export type AccountKeyState = "active" | "invalid" | "revoked" | "no_access";

export interface DecryptedAccountKeys {
  readonly keys: AccountKeys;
  readonly state: AccountKeyState;
  /** id of the account_shopee_key row (for the health-check to update). */
  readonly id: string;
}

/**
 * Decrypts the appSecret of the account's most recent AccountShopeeKey (in memory —
 * never persisted/logged). `null` when the account has no registered key.
 */
export async function decryptedAccountKeys(
  accountId: string,
  client: PrismaClient = prisma,
): Promise<DecryptedAccountKeys | null> {
  const row = await withAccount(
    accountId,
    (tx) =>
      tx.accountShopeeKey.findFirst({
        where: { accountId },
        orderBy: { createdAt: "desc" },
      }),
    client,
  );
  if (!row) return null;

  const blob = JSON.parse(row.appSecretRef) as EncryptedBlob;
  const appSecret = decrypt(blob, keyProviderFromEnv()).toString("utf8");
  return {
    keys: { appId: row.appId, appSecret },
    state: row.state as AccountKeyState,
    id: row.id,
  };
}

// ── Process cache per accountId (short TTL) ──────────────────────────────────

interface CacheEntry {
  client: ShopeeClient;
  expiresAt: number;
}
const CACHE = new Map<string, CacheEntry>();
const TTL_MS = 60_000;

/** Invalidates an account's ShopeeClient cache (e.g. after a health-check). */
export function invalidateShopeeAccount(accountId: string): void {
  CACHE.delete(accountId);
}

/**
 * Builds (memoized) the REAL ShopeeClient ALREADY with the account's keys. When
 * there are keys AND state=`active`, `client.account` is exposed → `convertAffiliate`
 * generates a real link. No keys / state ≠ active → central-only facade (generic).
 */
export async function shopeeForAccount(
  accountId: string,
  client: PrismaClient = prisma,
): Promise<ShopeeClient> {
  const now = Date.now();
  const cached = CACHE.get(accountId);
  if (cached && cached.expiresAt > now) return cached.client;

  const cc = await decryptedAccountKeys(accountId, client);
  const shopee = cc
    ? createShopeeFromEnv({ accountKeys: cc.keys, accountKeysState: cc.state })
    : createShopeeFromEnv();

  CACHE.set(accountId, { client: shopee, expiresAt: now + TTL_MS });
  return shopee;
}
