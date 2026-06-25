// REAL health-check of the ACCOUNT keys — cheap signed probe.
//
// (integracao-shopee §Ciclo de vida das chaves "Health-check (chamada barata
// assinada) ao conectar E periodicamente" + "Transição de estado disparada pelo
// health-check".)
//
// The probe signs with the ACCOUNT keys (same SHA256(AppId+ts+payload+secret)
// mechanic) and DERIVES the real credential state from the response:
//  - 200 + data            → "active";
//  - 10035                 → "no_access" (Open API not approved);
//  - 10020/10024 (sign)    → "invalid" (signature/credential refused);
//  - 5xx/network           → null (transient: does NOT downgrade — keeps the state).
//
// Real-only: the `Transport` is INJECTED (in production, `transportFetch()` from
// network.ts). The tests exercise signing+classification without network.

import { signRequest } from "./signature.js";
import type { SigningMaterial } from "./signature.js";
import {
  errorCode,
  ENDPOINT_BR,
  ERR_NO_ACCESS,
  ERRS_INVALID_SIGN,
} from "./graphql.js";
import type { GraphQLResponse } from "./graphql.js";
import type { Transport } from "./real-client.js";
import type { AccountKeys } from "./types.js";

/** Liveness state of an account's Shopee key (mirrors ShopeeKeyState). */
export type ProbeKeyState = "active" | "invalid" | "revoked" | "no_access";

/**
 * Lightweight health-check probe body: minimal query that requires a valid account
 * credential. Fixed (byte-for-byte signable).
 *
 * // VALIDATE-E2E: the exact cheapest query that fails with 10035 without Open API
 * // access and with 10020/10024 when the signature/credential is invalid.
 * // `shopeeOfferV2` with 1 item (or a quota/self endpoint) works; the body is
 * // fixed so it stays signable.
 */
export function bodyHealthProbe(): string {
  return JSON.stringify({
    query: `{shopeeOfferV2(page:0,limit:1){nodes{commissionRate}}}`,
  });
}

/**
 * REAL PROBE signed with the ACCOUNT keys. Derives the real credential state from
 * the response (see table at the top). Returns `null` in a TRANSIENT case (5xx /
 * network) — the caller keeps the previous state (does not downgrade on a hiccup).
 *
 * @param keys      ACCOUNT appId/appSecret (decrypted in memory by the edge).
 * @param transport injectable GraphQL POST (real: transportFetch()).
 * @param nowMs     clock (injectable for tests); defaults to Date.now().
 */
export async function probeAccountKeys(
  keys: AccountKeys,
  transport: Transport,
  nowMs: number = Date.now(),
): Promise<ProbeKeyState | null> {
  const body = bodyHealthProbe();
  const material: SigningMaterial = keys;
  const signed = signRequest(material, body, nowMs);

  let resp;
  try {
    // // VALIDATE-E2E: real POST against ENDPOINT_BR.
    resp = await transport(ENDPOINT_BR, signed.headers, signed.payload);
  } catch {
    return null; // network → transient, does NOT downgrade.
  }
  if (resp.status >= 500) return null; // 5xx → transient.

  const gql = resp.json as GraphQLResponse<unknown>;
  const code = errorCode(gql);
  if (code == null) return "active";
  if (code === ERR_NO_ACCESS) return "no_access";
  if (ERRS_INVALID_SIGN.includes(code)) return "invalid";
  return "invalid"; // other auth codes → invalid.
}
