// REDIRECT — repo do redirect_wrapper (GET-OR-CREATE).
//
// O wrapper embrulha TODO link de produto postado (genérico OU afiliado): é o
// link curto que vai na mensagem, no formato /r/:batch_id/:grupo_id/:token. Há
// EXATAMENTE UM wrapper por (batch_id, grupo_id) — a UNIQUE do schema — pra que
// o clique case pela chave (batch_id, grupo_id) (metricas.md §atribuição) e pra
// não explodir links (um por campanha×grupo, cacheado — metricas.md §direção).
//
// `destino` é o link REAL do produto, reconstruído do par canônico — NUNCA o
// originUrl colado (schema: redirect_wrapper.destino). O id é um slug curto
// estável; o token (token.ts) viaja separado no caminho e impede forja.
//
// Get-or-create idempotente: chamadas concorrentes pro mesmo par convergem num
// único wrapper (upsert ON CONFLICT (batch_id, grupo_id)). A função é pura sobre
// a porta WrapperStore; a borda liga o store ao Prisma (dentro de withConta).

import { tokenWrapper } from "./token.js";

export interface WrapperRow {
  id: string;
  contaId: string;
  batchId: string;
  grupoId: string;
  destino: string;
}

export interface WrapperStore {
  /** Lê o wrapper do par, se já existe. */
  buscar(batchId: string, grupoId: string): Promise<WrapperRow | null>;
  /**
   * Insere o wrapper; ON CONFLICT (batch_id, grupo_id) NÃO recria — retorna o
   * existente. Idempotente sob concorrência.
   */
  inserir(row: WrapperRow): Promise<WrapperRow>;
}

export interface GerarSlug {
  (): string;
}

export interface WrapperRepoDeps {
  store: WrapperStore;
  segredoToken: string;
  /** Base pública do redirector (ex. https://r.divulga.app). Sem barra final. */
  baseUrl: string;
  /** Gera o slug curto do wrapper (uuid/nanoid na borda). */
  gerarSlug: GerarSlug;
}

export interface WrapperPublico {
  /** Slug curto (PK). */
  id: string;
  /** URL completa /r/:batch/:grupo/:token pronta pra ir na mensagem. */
  url: string;
  destino: string;
}

/**
 * GET-OR-CREATE: garante um único wrapper pro par (batch_id, grupo_id) e devolve
 * a URL curta assinada (com o token anti-forja). Reentrante/idempotente.
 *
 * `destino` é exigido só na criação (link real do produto). Em chamadas
 * subsequentes o destino persistido é mantido (estável no link já postado).
 */
export async function obterOuCriarWrapper(
  deps: WrapperRepoDeps,
  p: { contaId: string; batchId: string; grupoId: string; destino: string },
): Promise<WrapperPublico> {
  const existente = await deps.store.buscar(p.batchId, p.grupoId);
  const row =
    existente ??
    (await deps.store.inserir({
      id: deps.gerarSlug(),
      contaId: p.contaId,
      batchId: p.batchId,
      grupoId: p.grupoId,
      destino: p.destino,
    }));

  return montarPublico(deps, row);
}

function montarPublico(
  deps: Pick<WrapperRepoDeps, "segredoToken" | "baseUrl">,
  row: WrapperRow,
): WrapperPublico {
  const token = tokenWrapper(deps.segredoToken, {
    contaId: row.contaId,
    batchId: row.batchId,
    grupoId: row.grupoId,
  });
  const base = deps.baseUrl.replace(/\/+$/, "");
  return {
    id: row.id,
    url: `${base}/r/${encodeURIComponent(row.batchId)}/${encodeURIComponent(
      row.grupoId,
    )}/${token}`,
    destino: row.destino,
  };
}
