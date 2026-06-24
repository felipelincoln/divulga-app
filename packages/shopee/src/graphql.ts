// Payloads GraphQL da Shopee Affiliate API — estrutura REAL.
//
// (integracao-shopee §Confirmado, ao vivo contra o endpoint BR.)
//  - productOfferV2(itemId:<Int>, shopId:<Int>){nodes{productName priceMin
//    imageUrl commissionRate shopName}} — itemId/shopId vão INLINE como Int
//    (variável Int64 é rejeitada — erro 10010). Retorno em nodes[].
//  - generateShortLink(input:{originUrl, subIds[]}){shortLink} (≤5 subIds).
//
// O body é serializado UMA vez e assinado byte-a-byte (ver assinatura.ts:
// re-serializar depois de assinar é a causa nº1 de "Invalid Signature").

import type { ParCanonico, SubIds } from "./types.js";

export const ENDPOINT_BR = "https://open-api.affiliate.shopee.com.br/graphql";

/** Códigos de erro Shopee relevantes (integracao-shopee). */
export const ERRO_RATE_LIMIT = 10030; // rate-limit → backoff interno
export const ERRO_INT64 = 10010; // Int64 rejeitado (id deve ir inline como Int)
export const ERRO_SUBID = 11001; // subId com `-`/`_`
export const ERRO_SEM_ACESSO = 10035; // Open API não aprovada (sem-acesso)
// Assinatura inválida — body re-serializado, ts em ms, ou relógio fora da janela
// ~5min (integracao-shopee §Direção "causa nº1 de Invalid Signature"). A Shopee
// reporta a falha de assinatura em mais de um código conforme a versão; tratamos
// o conjunto como "invalid sign".
export const ERRO_INVALID_SIGN = 10020;
export const ERROS_INVALID_SIGN: readonly number[] = [10020, 10024];

/**
 * Monta o body JSON da query `productOfferV2`. itemId/shopId vão INLINE na query
 * como Int (não como variável) — exigência confirmada (erro 10010). Como são
 * numéricos validados (bigint), não há injeção de string.
 */
export function bodyProductOffer(par: ParCanonico): string {
  const query =
    `{productOfferV2(itemId:${par.itemId.toString()},shopId:${par.shopId.toString()})` +
    `{nodes{productName priceMin imageUrl commissionRate shopName}}}`;
  return JSON.stringify({ query });
}

/**
 * Monta o body da mutation `generateShortLink`. `originUrl` é o link LIMPO
 * reconstruído do par canônico; `subIds` = [campanha, grupo] (subId1, subId2)
 * por posição. O caller já validou os subIds (alfanum, sem `-`/`_`).
 *
 * Os args vão INLINE (não via `variables`): o GraphQL da Shopee BR rejeita a
 * declaração de tipo `$input:GenerateShortLinkInput!` ("Unknown type") — só
 * aceita o input literal inline, igual `productOfferV2`/`conversionReport`.
 * Validado e2e contra o endpoint BR. `JSON.stringify` em cada valor escapa
 * aspas/unicode; o body é assinado byte-a-byte (não re-serializar depois).
 */
export function bodyGenerateShortLink(originUrl: string, subIds: SubIds): string {
  const subs = [subIds.campanha, subIds.grupo].map((s) => JSON.stringify(s)).join(",");
  const query =
    `mutation{generateShortLink(input:{originUrl:${JSON.stringify(originUrl)},subIds:[${subs}]}){shortLink}}`;
  return JSON.stringify({ query });
}

// ────────────────────────────────────────────────────────────────────────────
// Relatório de comissão (conversionReport ao-vivo / validatedReport confirmado)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Body do `conversionReport` (ao vivo, projeção) — janela [desdeSeg, ateSeg] em
 * Unix SEGUNDOS, paginado por `scrollId` (cursor de ~30s). Os subIds voltam
 * concatenados no `utmContent` (subId1-subId2-…) → a reconciliação faz o parse
 * posicional.
 *
 * // VALIDAR-E2E: os nomes exatos dos campos do relatório BR (corpo + cursor),
 * // o formato do `utmContent` com 2 subIds e a vida do `scrollId`.
 */
export function bodyConversionReport(
  desdeSeg: number,
  ateSeg: number,
  scrollId?: string,
): string {
  const args =
    `purchaseTimeStart:${desdeSeg.toString()},purchaseTimeEnd:${ateSeg.toString()},limit:500` +
    (scrollId ? `,scrollId:${JSON.stringify(scrollId)}` : "");
  return JSON.stringify({
    query:
      `{conversionReport(${args}){` +
      `nodes{conversionId utmContent totalCommission}` +
      `pageInfo{hasNextPage scrollId}}}`,
  });
}

/**
 * Body do `validatedReport` (relatório de comissão VALIDADA, confirmado/pagável).
 *
 * Ao contrário do `conversionReport`, o `validatedReport` NÃO tem janela de tempo
 * (schema REAL BR, confirmado e2e): só aceita `validationId:Int64`, `limit:Int` e
 * `scrollId:String` — passar `purchaseTimeStart`/`purchaseTimeEnd` retorna
 * "Unknown argument" (extensions.code=10010). O relatório INTEIRO já é o conjunto
 * validado, então varremos TUDO paginando por `scrollId`; o caller deduplica por
 * `conversionId` (a reconciliação é idempotente). O node tem `totalCommission` —
 * que É a comissão validada (NÃO existe campo `validatedCommission`).
 */
export function bodyValidatedReport(scrollId?: string): string {
  return JSON.stringify({
    query:
      `{validatedReport(limit:500${scrollId ? `,scrollId:${JSON.stringify(scrollId)}` : ""}){` +
      `nodes{conversionId utmContent totalCommission}` +
      `pageInfo{hasNextPage scrollId}}}`,
  });
}

/** Node de uma linha do relatório de comissão (conversion/validated). */
export interface ConversionReportNode {
  conversionId: string;
  utmContent?: string | null;
  /**
   * Comissão (reais como string). No `conversionReport` é a projeção ao-vivo; no
   * `validatedReport` é a comissão JÁ validada (o relatório inteiro é o conjunto
   * validado). É a fonte de receita em AMBOS os modos.
   */
  totalCommission?: string | null;
  /**
   * Não existe no schema REAL BR (nem em conversionReport nem em validatedReport);
   * mantido opcional só por compat. A receita validada vem de `totalCommission`.
   */
  validatedCommission?: string | null;
}

/** Página do relatório (nodes + cursor). */
export interface RelatorioPaginaGraphQL {
  nodes: ConversionReportNode[];
  pageInfo: { hasNextPage: boolean; scrollId?: string | null };
}

/** Resposta do relatório (conversionReport OU validatedReport — chave variável). */
export interface RelatorioRespostaGraphQL {
  conversionReport?: RelatorioPaginaGraphQL;
  validatedReport?: RelatorioPaginaGraphQL;
}

/** Forma do node retornado por productOfferV2. */
export interface ProductOfferNode {
  productName?: string | null;
  priceMin?: string | null; // reais como string
  imageUrl?: string | null;
  commissionRate?: string | null;
  shopName?: string | null;
}

export interface RespostaGraphQL<T> {
  data?: T;
  errors?: ReadonlyArray<{ message?: string; extensions?: { code?: number } }>;
}

/** Extrai o 1º código de erro da resposta GraphQL, se houver. */
export function codigoErro(resp: RespostaGraphQL<unknown>): number | undefined {
  return resp.errors?.find((e) => e.extensions?.code != null)?.extensions?.code;
}
