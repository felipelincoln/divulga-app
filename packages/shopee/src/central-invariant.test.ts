// INVARIANT: the CENTRAL key never generates an affiliate link.
//
// "Physical separation of capabilities" — not a convention, an impossibility. The
// test PROVES that:
//  1. The central client does NOT have the `generateAffiliateLink` method (physical
//     capability absent) — `central.generatesLink === false` is the discriminator.
//  2. The central key material is NEVER injected into a path that calls
//     generateShortLink: the only carrier is the `account` client, which signs with
//     the ACCOUNT keys (appId different from the central in the signed payload).
//  3. Without account keys, the facade does NOT expose `account` → conversion impossible.

import { describe, expect, it } from "vitest";

import { computeSignature } from "./signature.js";
import { ENDPOINT_BR } from "./graphql.js";
import { createRealShopeeClient, type HttpResponse, type Transport } from "./real-client.js";
import { TokenBucket } from "./token-bucket.js";

function tb() {
  return new TokenBucket({
    globalCapacity: 100, globalRefillPerSec: 100, perAccountCapacity: 100, perAccountRefillPerSec: 100,
  });
}

describe("INVARIANT central key never generates a link", () => {
  it("the central client does not expose generateAffiliateLink (physical capability absent)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "active",
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    // TS: `central` does not have the method; runtime: proves it is undefined.
    expect((c.central as unknown as { generateAffiliateLink?: unknown }).generateAffiliateLink).toBeUndefined();
    expect(c.central.generatesLink).toBe(false);
  });

  it("only the account client generates a link (generatesLink === true)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "active",
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    expect(c.account).toBeDefined();
    expect(c.account!.generatesLink).toBe(true);
  });

  it("without account keys, the facade does NOT expose conversion (generic link)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    expect(c.account).toBeUndefined();
  });

  it("PROOF: generateShortLink is only called with the ACCOUNT keys' signature, never the central's", async () => {
    const CENTRAL = { appId: "CENTRAL_APP", appSecret: "central-secret" };
    const ACCOUNT = { appId: "CONTA_APP", appSecret: "conta-secret" };

    // We capture EVERY call to the transport and the Authorization header.
    const calls: Array<{ payload: string; auth: string }> = [];
    const transport: Transport = async (_e, headers, payload) => {
      calls.push({ payload, auth: headers.Authorization ?? "" });
      if (payload.includes("generateShortLink")) {
        return { status: 200, json: { data: { generateShortLink: { shortLink: "https://s.shopee.com.br/abc" } } } } as HttpResponse;
      }
      return { status: 200, json: { data: { productOfferV2: { nodes: [] } } } } as HttpResponse;
    };

    const c = createRealShopeeClient({
      central: CENTRAL,
      accountKeys: ACCOUNT,
      accountKeysState: "active",
      transport,
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
      nowMs: () => 1_700_000_000_000,
    });

    // central resolve (productOfferV2) — signs with CENTRAL.
    await c.central.resolve("https://shopee.com.br/product/9/9", "conta-1");
    // account converts (generateShortLink) — signs with ACCOUNT.
    await c.account!.generateAffiliateLink({ shopId: 9n, itemId: 9n }, { campaign: "camp", group: "grp" });

    const ts = Math.floor(1_700_000_000_000 / 1000);

    const offer = calls.find((x) => x.payload.includes("productOfferV2"))!;
    const short = calls.find((x) => x.payload.includes("generateShortLink"))!;

    // The productOfferV2 was signed by CENTRAL.
    expect(offer.auth).toContain(`Credential=${CENTRAL.appId}`);
    expect(offer.auth).toContain(computeSignature(CENTRAL, ts, offer.payload));

    // The generateShortLink was signed by the ACCOUNT keys — NEVER by the central.
    expect(short.auth).toContain(`Credential=${ACCOUNT.appId}`);
    expect(short.auth).toContain(computeSignature(ACCOUNT, ts, short.payload));

    // NEGATIVE PROOF: the central signature does NOT match the generateShortLink payload.
    expect(short.auth).not.toContain(`Credential=${CENTRAL.appId}`);
    expect(short.auth).not.toContain(computeSignature(CENTRAL, ts, short.payload));

    // And no call using the central material carried generateShortLink.
    const centralCalledShortLink = calls.some(
      (x) => x.payload.includes("generateShortLink") && x.auth.includes(`Credential=${CENTRAL.appId}`),
    );
    expect(centralCalledShortLink).toBe(false);
  });

  it("account keys NOT active → facade does not expose conversion (pause+notify, never silently generic)", () => {
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "invalid",
      transport: async () => ({ status: 200, json: {} }),
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    expect(c.account).toBeUndefined();
  });

  it("endpoint is always the BR one", async () => {
    const eps: string[] = [];
    const c = createRealShopeeClient({
      central: { appId: "C", appSecret: "s" },
      accountKeys: { appId: "CONTA", appSecret: "x" },
      accountKeysState: "active",
      transport: async (e, _h, payload) => {
        eps.push(e);
        return payload.includes("generateShortLink")
          ? { status: 200, json: { data: { generateShortLink: { shortLink: "https://s.shopee.com.br/z" } } } }
          : { status: 200, json: { data: { productOfferV2: { nodes: [] } } } };
      },
      tokenBucket: tb(),
      dns: async () => ["1.2.3.4"],
      fetchImage: async () => ({ status: 200 }),
    });
    await c.central.resolve("https://shopee.com.br/product/1/2", "conta-1");
    await c.account!.generateAffiliateLink({ shopId: 1n, itemId: 2n }, { campaign: "a", group: "b" });
    expect(eps.every((e) => e === ENDPOINT_BR)).toBe(true);
  });
});
