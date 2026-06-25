// Borda: chaves Shopee DA CONTA — decifra o appSecret (em memória) e monta o
// ShopeeClient REAL já com as chaves da conta injetadas.
//
// A decifragem mora AQUI (borda api/workers, que já importam @divulga/crypto) e
// NÃO em @divulga/shopee — inverter a direção de deps (shopee→crypto) é proibido.
// O resultado em claro é passado p/ `criarShopeeDoEnv({chavesConta, estado})`,
// que já aceita esses params. (integracao-shopee §Segredos "decifrado só no
// worker de assinatura, em memória, nunca persistido decifrado".)
//
// MEMOIZA o ShopeeClient por contaId (TTL curto) p/ não decifrar+montar a cada
// link/mensagem; `invalidarShopeeConta` zera o cache (chamado pelo health-check
// quando o estado da chave muda).

import { prisma, withAccount } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import { decrypt, keyProviderFromEnv } from "@divulga/crypto";
import type { EncryptedBlob } from "@divulga/crypto";
import { createShopeeFromEnv } from "@divulga/shopee";
import type { AccountKeys, ShopeeClient } from "@divulga/shopee";

/** Estado de vida da chave Shopee da conta (espelha ChaveShopeeEstado). */
export type AccountKeyState = "ativa" | "invalida" | "revogada" | "sem_acesso";

export interface DecryptedAccountKeys {
  readonly keys: AccountKeys;
  readonly state: AccountKeyState;
  /** id da linha chave_shopee_conta (p/ o health-check atualizar). */
  readonly id: string;
}

/**
 * Decifra o appSecret da ChaveShopeeConta mais recente da conta (em memória —
 * nunca persistido/logado). `null` quando a conta não tem chave cadastrada.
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

// ── Cache de processo por contaId (TTL curto) ────────────────────────────────

interface CacheEntry {
  client: ShopeeClient;
  expiresAt: number;
}
const CACHE = new Map<string, CacheEntry>();
const TTL_MS = 60_000;

/** Invalida o cache do ShopeeClient de uma conta (ex.: após health-check). */
export function invalidateShopeeAccount(accountId: string): void {
  CACHE.delete(accountId);
}

/**
 * Constrói (memoizado) o ShopeeClient REAL JÁ com as chaves da conta. Quando há
 * chaves E estado=`ativa`, `client.conta` fica exposto → `converterAfiliado`
 * gera link real. Sem chaves / estado ≠ ativa → fachada só-central (genérico).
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
