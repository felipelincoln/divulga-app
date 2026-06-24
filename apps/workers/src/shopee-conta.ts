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

import { prisma, withConta } from "@divulga/db";
import type { PrismaClient } from "@divulga/db";
import { decrypt, keyProviderFromEnv } from "@divulga/crypto";
import type { EncryptedBlob } from "@divulga/crypto";
import { criarShopeeDoEnv } from "@divulga/shopee";
import type { ChavesConta, ShopeeClient } from "@divulga/shopee";

/** Estado de vida da chave Shopee da conta (espelha ChaveShopeeEstado). */
export type EstadoChaveConta = "ativa" | "invalida" | "revogada" | "sem_acesso";

export interface ChavesContaDecifradas {
  readonly chaves: ChavesConta;
  readonly estado: EstadoChaveConta;
  /** id da linha chave_shopee_conta (p/ o health-check atualizar). */
  readonly id: string;
}

/**
 * Decifra o appSecret da ChaveShopeeConta mais recente da conta (em memória —
 * nunca persistido/logado). `null` quando a conta não tem chave cadastrada.
 */
export async function chavesContaDecifradas(
  contaId: string,
  client: PrismaClient = prisma,
): Promise<ChavesContaDecifradas | null> {
  const row = await withConta(
    contaId,
    (tx) =>
      tx.chaveShopeeConta.findFirst({
        where: { contaId },
        orderBy: { criadoEm: "desc" },
      }),
    client,
  );
  if (!row) return null;

  const blob = JSON.parse(row.appSecretRef) as EncryptedBlob;
  const appSecret = decrypt(blob, keyProviderFromEnv()).toString("utf8");
  return {
    chaves: { appId: row.appId, appSecret },
    estado: row.estado as EstadoChaveConta,
    id: row.id,
  };
}

// ── Cache de processo por contaId (TTL curto) ────────────────────────────────

interface EntradaCache {
  client: ShopeeClient;
  expiraEm: number;
}
const CACHE = new Map<string, EntradaCache>();
const TTL_MS = 60_000;

/** Invalida o cache do ShopeeClient de uma conta (ex.: após health-check). */
export function invalidarShopeeConta(contaId: string): void {
  CACHE.delete(contaId);
}

/**
 * Constrói (memoizado) o ShopeeClient REAL JÁ com as chaves da conta. Quando há
 * chaves E estado=`ativa`, `client.conta` fica exposto → `converterAfiliado`
 * gera link real. Sem chaves / estado ≠ ativa → fachada só-central (genérico).
 */
export async function shopeeDaConta(
  contaId: string,
  client: PrismaClient = prisma,
): Promise<ShopeeClient> {
  const agora = Date.now();
  const cached = CACHE.get(contaId);
  if (cached && cached.expiraEm > agora) return cached.client;

  const cc = await chavesContaDecifradas(contaId, client);
  const shopee = cc
    ? criarShopeeDoEnv({ chavesConta: cc.chaves, estadoChavesConta: cc.estado })
    : criarShopeeDoEnv();

  CACHE.set(contaId, { client: shopee, expiraEm: agora + TTL_MS });
  return shopee;
}
