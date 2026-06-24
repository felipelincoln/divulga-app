// REDIRECT — repo do redirect_wrapper (GET-OR-CREATE).
//
// O wrapper embrulha TODO link de produto postado (genérico OU afiliado): é o
// link curto que vai na mensagem, no formato /r/:slug — UM segmento só. O `id`
// (PK) É o slug: um token curto base62 ALEATÓRIO (~9-11 chars, ~64 bits) gerado
// na criação. Sendo inadivinhável, ele é a própria chave anti-forja: sem token
// HMAC separado no caminho — quem não tem o slug não acha o wrapper (404).
//
// Há EXATAMENTE UM wrapper por (batch_id, grupo_id, produto_canonico_id) — a
// UNIQUE do schema. O produto entra na chave pra que cada PRODUTO da campanha
// (mesmo batch_id=campanha_id) tenha seu próprio destino+slug; sem ele todos os
// produtos reusariam o wrapper do 1º e o /r/ levaria pro produto errado. O
// clique ainda atribui pela chave (batch_id, grupo_id) (metricas.md §atribuição;
// o produto só refina o destino). A resolução PÚBLICA é pelo `id`/slug.
//
// `destino` é o link REAL do produto, reconstruído do par canônico — NUNCA o
// originUrl colado (schema: redirect_wrapper.destino).
//
// Get-or-create idempotente: chamadas concorrentes pro mesmo par convergem num
// único wrapper (upsert ON CONFLICT (batch_id, grupo_id)). A função é pura sobre
// a porta WrapperStore; a borda liga o store ao Prisma (dentro de withConta).

import { randomBytes } from "node:crypto";

const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** Bytes de entropia → ~10-11 chars base62 (~64 bits). Inadivinhável online. */
const SLUG_BYTES = 8;

/**
 * Gera o slug curto (PK pública na rota /r/:slug). base62 sobre `randomBytes`
 * (CSPRNG, sem dependência nova). ~64 bits → colisão desprezível; a UNIQUE de
 * `id` (PK) ainda barra qualquer colisão real (a criação 404 não acontece: o
 * INSERT por par é get-or-create; uma colisão de slug entre PARES distintos
 * lançaria no INSERT e a chamada seria reexecutada pelo replay do producer).
 */
export function gerarSlugCurto(): string {
  const buf = randomBytes(SLUG_BYTES);
  let out = "";
  for (const b of buf) out += BASE62[b % 62];
  return out;
}

export interface WrapperRow {
  id: string;
  contaId: string;
  batchId: string;
  grupoId: string;
  produtoCanonicoId: string;
  destino: string;
}

export interface WrapperStore {
  /** Lê o wrapper da tripla (batch, grupo, produto), se já existe. */
  buscar(
    batchId: string,
    grupoId: string,
    produtoCanonicoId: string,
  ): Promise<WrapperRow | null>;
  /**
   * Insere o wrapper; ON CONFLICT (batch_id, grupo_id, produto_canonico_id) NÃO
   * recria — retorna o existente. Idempotente sob concorrência.
   */
  inserir(row: WrapperRow): Promise<WrapperRow>;
}

export interface GerarSlug {
  (): string;
}

export interface WrapperRepoDeps {
  store: WrapperStore;
  /** Base pública do redirector (ex. https://r.divulga.app). Sem barra final. */
  baseUrl: string;
  /** Gera o slug curto (PK pública) do wrapper. Default na borda = gerarSlugCurto. */
  gerarSlug: GerarSlug;
}

export interface WrapperPublico {
  /** Slug curto (PK) — o identificador PÚBLICO na rota /r/:slug. */
  id: string;
  /** URL completa /r/:slug pronta pra ir na mensagem. */
  url: string;
  destino: string;
}

/**
 * GET-OR-CREATE: garante um único wrapper pro par (batch_id, grupo_id) e devolve
 * a URL curta /r/:slug (o slug = id é a chave inadivinhável). Reentrante/idempotente.
 *
 * `destino` é exigido só na criação (link real do produto). Em chamadas
 * subsequentes o destino persistido é mantido (estável no link já postado).
 */
export async function obterOuCriarWrapper(
  deps: WrapperRepoDeps,
  p: {
    contaId: string;
    batchId: string;
    grupoId: string;
    produtoCanonicoId: string;
    destino: string;
  },
): Promise<WrapperPublico> {
  const existente = await deps.store.buscar(
    p.batchId,
    p.grupoId,
    p.produtoCanonicoId,
  );
  const row =
    existente ??
    (await deps.store.inserir({
      id: deps.gerarSlug(),
      contaId: p.contaId,
      batchId: p.batchId,
      grupoId: p.grupoId,
      produtoCanonicoId: p.produtoCanonicoId,
      destino: p.destino,
    }));

  return montarPublico(deps, row);
}

function montarPublico(
  deps: Pick<WrapperRepoDeps, "baseUrl">,
  row: WrapperRow,
): WrapperPublico {
  const base = deps.baseUrl.replace(/\/+$/, "");
  return {
    id: row.id,
    url: `${base}/r/${encodeURIComponent(row.id)}`,
    destino: row.destino,
  };
}
