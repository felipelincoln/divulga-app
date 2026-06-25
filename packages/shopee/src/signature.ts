// Signing of the Shopee Affiliate API GraphQL requests — REAL.
//
// Auth = signature, NO OAuth. Each call is self-signed:
//   Signature = SHA256( AppId + Timestamp + Payload + Secret )   (hex)
// in the header:
//   Authorization: SHA256 Credential={AppId}, Timestamp={ts}, Signature={sig}
//
// CRITICAL (integracao-shopee §Direção):
//  - It's SHA256(concat), NOT HMAC. (HMAC with partner_key belongs to the sellers'
//    Partner API — a different product.)
//  - Timestamp is Unix in SECONDS (not ms) — a clock outside the ~5min window → error.
//  - #1 cause of "Invalid Signature": re-serializing the body AFTER signing. That's
//    why we sign and send the SAME exact string (see real-client.ts: the signed
//    payload is the body sent byte-for-byte).
//  - Logging Payload + Secret together is forbidden (the natural debug path). This
//    function does NOT log; the secret only enters the digest.
//
// Same mechanics for the central key (reads product) and for the account keys
// (convert the link); only which AppId/Secret pair signs changes.

import { createHash } from "node:crypto";

/** Minimum material to sign: the AppId/AppSecret pair (central OR account). */
export interface SigningMaterial {
  readonly appId: string;
  readonly appSecret: string;
}

export interface SignedRequest {
  /** The Unix timestamp in SECONDS used in the signature (and in the header). */
  readonly timestamp: number;
  /** The SHA256 signature in lowercase hex. */
  readonly signature: string;
  /** Headers ready for the request (Authorization + Content-Type). */
  readonly headers: Record<string, string>;
  /** The EXACT payload that was signed — MUST be the body sent byte-for-byte. */
  readonly payload: string;
}

/**
 * Signs a GraphQL payload (the exact JSON string of the body). Returns the
 * timestamp, the signature and the headers — and hands back the SAME `payload`
 * to force the caller to send exactly what was signed (anti "Invalid Signature"
 * via re-serialization).
 *
 * @param material AppId/AppSecret (central or account).
 * @param payload  GraphQL request JSON body, ALREADY serialized.
 * @param nowMs    Clock (injectable for tests); default Date.now().
 */
export function signRequest(
  material: SigningMaterial,
  payload: string,
  nowMs: number = Date.now(),
): SignedRequest {
  // Unix timestamp in SECONDS (NOT ms — documented foot-gun).
  const timestamp = Math.floor(nowMs / 1000);

  // base = AppId + Timestamp + Payload + Secret  (concat, NOT HMAC).
  const base = `${material.appId}${timestamp}${payload}${material.appSecret}`;
  const signature = createHash("sha256").update(base, "utf8").digest("hex");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `SHA256 Credential=${material.appId}, Timestamp=${timestamp}, Signature=${signature}`,
  };

  return { timestamp, signature, headers, payload };
}

/**
 * Recomputes the SHA256(AppId+Timestamp+Payload+Secret) signature. Exposed so the
 * invariant test can PROVE the mechanics without depending on the network.
 */
export function computeSignature(
  material: SigningMaterial,
  timestamp: number,
  payload: string,
): string {
  const base = `${material.appId}${timestamp}${payload}${material.appSecret}`;
  return createHash("sha256").update(base, "utf8").digest("hex");
}
