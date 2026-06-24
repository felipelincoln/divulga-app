// @divulga/api — ACIONADORES dos producers (colagem de campanha + disparo rápido).
//
// Fiação fina: carrega o CampanhaSnapshot do banco e delega a LÓGICA aos
// producers de @divulga/domain. A API NÃO reimplementa nada — só monta o
// snapshot (template/cupom/variáveis/grupos elegíveis) e chama processarLink /
// dispararRapido. O envio real sai pela outbox → relay → fila.

import { prisma } from "@divulga/db";
import { criarShopeeDoEnv, type ShopeeClient } from "@divulga/shopee";
import { shopeeDaConta } from "@divulga/workers";
import {
  carregarCampanhaSnapshot as carregarCampanhaSnapshotDb,
  dispararRapido,
  processarLink,
  type CampanhaSnapshot,
  type DisparoRapidoEntrada,
  type PipelineDeps,
  type ProcessarLinkResultado,
} from "@divulga/domain";
import type { ContaId } from "@divulga/queue";

/**
 * Carrega o snapshot da campanha do banco: grupos-alvo ELEGÍVEIS (estado ativo,
 * membership ∈ {ativo,curado}, habilitado), template, variáveis, cupom, preview
 * e duração de cooldown (override da campanha ?? conta). A montagem mora em
 * @divulga/domain (producers/snapshot) — reusada pela ingestão do worker.
 */
export function carregarCampanhaSnapshot(
  contaId: string,
  campanhaId: string,
): Promise<CampanhaSnapshot | null> {
  return carregarCampanhaSnapshotDb(prisma, contaId, campanhaId);
}

/** Deps default dos producers — Shopee REAL (construído do ambiente). */
export function depsPadrao(shopee: ShopeeClient = criarShopeeDoEnv()): PipelineDeps {
  return { shopee, db: prisma };
}

/**
 * Deps dos producers JÁ com as chaves DA CONTA (C7): resolve o ShopeeClient
 * por-conta (decifra o appSecret na borda; memoizado). Com chaves ativas,
 * `deps.shopee.conta` fica exposto → a colagem com `converterAfiliado` gera link
 * real. Sem chaves → fachada só-central (genérico).
 */
export async function depsPadraoDaConta(contaId: string): Promise<PipelineDeps> {
  return { shopee: await shopeeDaConta(contaId), db: prisma };
}

/**
 * Rota CAMPANHA via COLAGEM: a UI cola 1 link → resolve/reserva/monta/grava por
 * grupo. (Sem onInbound/dedup de wire; o pipeline é o mesmo da ingestão.)
 * Resolve as deps por-conta (chaves Shopee da conta) ANTES de processar.
 */
export async function acionarColagem(
  contaId: string,
  campanhaId: string,
  linkCru: string,
  deps?: PipelineDeps,
): Promise<ProcessarLinkResultado> {
  const d = deps ?? (await depsPadraoDaConta(contaId));
  const campanha = await carregarCampanhaSnapshot(contaId, campanhaId);
  if (!campanha) {
    throw new Error(`campanha ${campanhaId} não encontrada`);
  }
  return processarLink(d, { contaId: contaId as ContaId, campanha, linkCru });
}

/** Rota DISPARO RÁPIDO: msg crua + grupos ad-hoc (passagem-livre). */
export async function acionarDisparoRapido(
  e: DisparoRapidoEntrada,
  deps?: PipelineDeps,
): Promise<{ aceitos: number }> {
  const d = deps ?? (await depsPadraoDaConta(e.contaId as string));
  return dispararRapido(d, e);
}
