// Health-check REAL das chaves DA CONTA — sonda barata assinada.
//
// (integracao-shopee §Ciclo de vida das chaves "Health-check (chamada barata
// assinada) ao conectar E periodicamente" + "Transição de estado disparada pelo
// health-check".)
//
// A sonda assina com as chaves DA CONTA (mesma mecânica SHA256(AppId+ts+payload+
// secret)) e DERIVA o estado real da credencial pela resposta:
//  - 200 + data            → "ativa";
//  - 10035                 → "sem_acesso" (Open API não aprovada);
//  - 10020/10024 (sign)    → "invalida" (assinatura/credencial recusada);
//  - 5xx/rede              → null (transitório: NÃO rebaixa — mantém o estado).
//
// Real-only: o `Transporte` é INJETADO (em produção, `transporteFetch()` de
// rede.ts). Os testes exercitam assinatura+classificação sem rede.

import { assinarRequisicao } from "./assinatura.js";
import type { MaterialAssinatura } from "./assinatura.js";
import {
  codigoErro,
  ENDPOINT_BR,
  ERRO_SEM_ACESSO,
  ERROS_INVALID_SIGN,
} from "./graphql.js";
import type { RespostaGraphQL } from "./graphql.js";
import type { Transporte } from "./real-client.js";
import type { ChavesConta } from "./types.js";

/** Estado de vida de uma chave Shopee da conta (espelha ChaveShopeeEstado). */
export type EstadoChaveSonda = "ativa" | "invalida" | "revogada" | "sem_acesso";

/**
 * Body leve da sonda de health-check: query mínima que exige credencial válida
 * da conta. Fixo (assinável byte-a-byte).
 *
 * // VALIDAR-E2E: a query exata mais barata que falha com 10035 sem acesso à
 * // Open API e com 10020/10024 quando a assinatura/credencial é inválida.
 * // `shopeeOfferV2` com 1 item (ou um endpoint de quota/self) serve; o body é
 * // fixo p/ permanecer assinável.
 */
export function bodyHealthProbe(): string {
  return JSON.stringify({
    query: `{shopeeOfferV2(page:0,limit:1){nodes{commissionRate}}}`,
  });
}

/**
 * SONDA REAL assinada com as chaves DA CONTA. Deriva o estado real da credencial
 * pela resposta (ver tabela no topo). Devolve `null` em caso TRANSITÓRIO (5xx /
 * rede) — o caller mantém o estado anterior (não rebaixa por um soluço).
 *
 * @param chaves     appId/appSecret DA CONTA (decifrado em memória pela borda).
 * @param transporte POST GraphQL injetável (real: transporteFetch()).
 * @param agoraMs    relógio (injetável p/ teste); default Date.now().
 */
export async function sondarChavesConta(
  chaves: ChavesConta,
  transporte: Transporte,
  agoraMs: number = Date.now(),
): Promise<EstadoChaveSonda | null> {
  const body = bodyHealthProbe();
  const material: MaterialAssinatura = chaves;
  const ass = assinarRequisicao(material, body, agoraMs);

  let resp;
  try {
    // // VALIDAR-E2E: POST real contra ENDPOINT_BR.
    resp = await transporte(ENDPOINT_BR, ass.headers, ass.payload);
  } catch {
    return null; // rede → transitório, NÃO rebaixa.
  }
  if (resp.status >= 500) return null; // 5xx → transitório.

  const gql = resp.json as RespostaGraphQL<unknown>;
  const code = codigoErro(gql);
  if (code == null) return "ativa";
  if (code === ERRO_SEM_ACESSO) return "sem_acesso";
  if (ERROS_INVALID_SIGN.includes(code)) return "invalida";
  return "invalida"; // demais códigos de auth → inválida.
}
