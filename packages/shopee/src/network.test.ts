// network.ts — REAL network implementations, exercised with an INJECTED `fetch`
// (no real network). Proves: the transport sends the payload byte-for-byte with
// the signed headers; the shortlink resolver follows 3xx and extracts the pair;
// the image fetcher reads body/headers and returns Location on 3xx.

import { describe, expect, it, vi } from "vitest";

import { ENDPOINT_BR } from "./graphql.js";
import { imageFetcher, secureShortlinkResolver, transportFetch } from "./network.js";

function response(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

describe("transportFetch", () => {
  it("POSTs to the endpoint with headers + payload byte-by-byte", async () => {
    const fetchImpl = vi.fn(async () =>
      response(200, JSON.stringify({ data: { productOfferV2: { nodes: [] } } })),
    );
    const t = transportFetch({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const payload = JSON.stringify({ query: "{ping}" });
    const headers = { Authorization: "SHA256 Credential=X, Timestamp=1, Signature=abc", "Content-Type": "application/json" };
    const r = await t(ENDPOINT_BR, headers, payload);

    expect(r.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(ENDPOINT_BR);
    expect(init!.method).toBe("POST");
    // EXACT payload (anti "Invalid Signature" from re-serialization).
    expect(init!.body).toBe(payload);
    expect(init!.headers).toBe(headers);
  });

  it("non-JSON body (5xx HTML) → json={} and status preserved", async () => {
    const fetchImpl = vi.fn(async () => response(503, "<html>oops</html>"));
    const t = transportFetch({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await t(ENDPOINT_BR, {}, "{}");
    expect(r.status).toBe(503);
    expect(r.json).toEqual({});
  });

  it("network error bubbles to the caller (becomes transient_failure up top)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const t = transportFetch({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(t(ENDPOINT_BR, {}, "{}")).rejects.toThrow("ECONNRESET");
  });
});

describe("imageFetcher (one hop)", () => {
  it("3xx → returns only the Location (does not read body)", async () => {
    const fetchImpl = vi.fn(async () =>
      response(302, "", { location: "https://shopee.com.br/product/1/2" }),
    );
    const f = imageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await f("https://s.shopee.com.br/abc", "1.2.3.4", 5000);
    expect(r.status).toBe(302);
    expect(r.location).toBe("https://shopee.com.br/product/1/2");
    expect(r.body).toBeUndefined();
  });

  it("200 → reads content-type + body", async () => {
    const fetchImpl = vi.fn(async () =>
      response(200, "JPEGBYTES", { "content-type": "image/jpeg" }),
    );
    const f = imageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await f("https://cf.shopee.com.br/x.jpg", "1.2.3.4", 5000);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe("image/jpeg");
    expect(r.body?.toString()).toBe("JPEGBYTES");
  });
});

describe("secureShortlinkResolver", () => {
  const publicDns = async () => ["1.2.3.4"];

  it("follows the shortlink's 302 and extracts (shopId, itemId)", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("s.shopee.com.br")) {
        return response(302, "", { location: "https://shopee.com.br/product/789/1011" });
      }
      return response(200, "");
    });
    const r = secureShortlinkResolver(
      publicDns,
      imageFetcher({ fetchImpl: fetchImpl as unknown as typeof fetch }),
    );
    const pair = await r("https://s.shopee.com.br/AbCdEf");
    expect(pair).toEqual({ shopId: 789n, itemId: 1011n });
  });

  it("refuses a host outside the allowlist (anti-SSRF)", async () => {
    const r = secureShortlinkResolver(publicDns, imageFetcher({ fetchImpl: (async () => response(200, "")) as unknown as typeof fetch }));
    await expect(r("https://evil.example.com/x")).rejects.toThrow(/allowlist/);
  });

  it("refuses when the host resolves to a private IP (anti-SSRF)", async () => {
    const privateDns = async () => ["169.254.169.254"]; // metadata
    const r = secureShortlinkResolver(privateDns, imageFetcher({ fetchImpl: (async () => response(200, "")) as unknown as typeof fetch }));
    await expect(r("https://s.shopee.com.br/AbCdEf")).rejects.toThrow(/private/);
  });
});
