// Assinatura das requisições GraphQL da Shopee Affiliate API — REAL.
//
// Auth = assinatura, SEM OAuth. Cada chamada é auto-assinada:
//   Signature = SHA256( AppId + Timestamp + Payload + Secret )   (hex)
// no header:
//   Authorization: SHA256 Credential={AppId}, Timestamp={ts}, Signature={sig}
//
// CRÍTICO (integracao-shopee §Direção):
//  - É SHA256(concat), NÃO HMAC. (O HMAC com partner_key é da Partner API de
//    vendedores — produto diferente.)
//  - Timestamp é Unix em SEGUNDOS (não ms) — relógio fora da janela ~5min → erro.
//  - Causa nº1 de "Invalid Signature": re-serializar o body DEPOIS de assinar.
//    Por isso assinamos e enviamos a MESMA string exata (ver real-client.ts:
//    o payload assinado é o body enviado byte-a-byte).
//  - Proibido logar Payload + Secret juntos (caminho natural de debug). Esta
//    função NÃO loga; o secret só entra no digest.
//
// Mesma mecânica pra chave central (lê produto) e pras chaves da conta
// (convertem link); muda só qual par AppId/Secret assina.

import { createHash } from "node:crypto";

/** Material mínimo pra assinar: o par AppId/AppSecret (central OU da conta). */
export interface MaterialAssinatura {
  readonly appId: string;
  readonly appSecret: string;
}

export interface RequisicaoAssinada {
  /** O timestamp Unix em SEGUNDOS usado na assinatura (e no header). */
  readonly timestamp: number;
  /** A assinatura SHA256 em hex minúsculo. */
  readonly signature: string;
  /** Headers prontos pra requisição (Authorization + Content-Type). */
  readonly headers: Record<string, string>;
  /** O payload EXATO que foi assinado — DEVE ser o body enviado byte-a-byte. */
  readonly payload: string;
}

/**
 * Assina um payload GraphQL (a string JSON do body, exata). Retorna o
 * timestamp, a assinatura e os headers — e devolve de volta o MESMO `payload`
 * pra forçar o caller a enviar exatamente o que foi assinado (anti
 * "Invalid Signature" por re-serialização).
 *
 * @param material AppId/AppSecret (central ou da conta).
 * @param payload  Body JSON da requisição GraphQL, JÁ serializado.
 * @param agoraMs  Relógio (injetável p/ teste); default Date.now().
 */
export function assinarRequisicao(
  material: MaterialAssinatura,
  payload: string,
  agoraMs: number = Date.now(),
): RequisicaoAssinada {
  // Timestamp Unix em SEGUNDOS (NÃO ms — bug-door documentado).
  const timestamp = Math.floor(agoraMs / 1000);

  // base = AppId + Timestamp + Payload + Secret  (concat, NÃO HMAC).
  const base = `${material.appId}${timestamp}${payload}${material.appSecret}`;
  const signature = createHash("sha256").update(base, "utf8").digest("hex");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `SHA256 Credential=${material.appId}, Timestamp=${timestamp}, Signature=${signature}`,
  };

  return { timestamp, signature, headers, payload };
}

/**
 * Recalcula a assinatura SHA256(AppId+Timestamp+Payload+Secret). Exposto pra
 * o teste de invariante poder PROVAR a mecânica sem depender de rede.
 */
export function calcularSignature(
  material: MaterialAssinatura,
  timestamp: number,
  payload: string,
): string {
  const base = `${material.appId}${timestamp}${payload}${material.appSecret}`;
  return createHash("sha256").update(base, "utf8").digest("hex");
}
