// rede.ts — implementações REAIS de rede, exercitadas com `fetch` INJETADO
// (sem rede real). Prova: o transporte envia o payload byte-a-byte com os
// headers assinados; o resolvedor de encurtado segue 3xx e extrai o par; o
// fetcher de imagem lê corpo/headers e devolve Location em 3xx.

import { describe, expect, it, vi } from "vitest";

import { ENDPOINT_BR } from "./graphql.js";
import { fetcherImagem, resolvedorEncurtadoSeguro, transporteFetch } from "./rede.js";

function resposta(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

describe("transporteFetch", () => {
  it("faz POST no endpoint com headers + payload byte-a-byte", async () => {
    const fetchImpl = vi.fn(async () =>
      resposta(200, JSON.stringify({ data: { productOfferV2: { nodes: [] } } })),
    );
    const t = transporteFetch({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const payload = JSON.stringify({ query: "{ping}" });
    const headers = { Authorization: "SHA256 Credential=X, Timestamp=1, Signature=abc", "Content-Type": "application/json" };
    const r = await t(ENDPOINT_BR, headers, payload);

    expect(r.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(ENDPOINT_BR);
    expect(init!.method).toBe("POST");
    // payload EXATO (anti "Invalid Signature" por re-serialização).
    expect(init!.body).toBe(payload);
    expect(init!.headers).toBe(headers);
  });

  it("corpo não-JSON (5xx HTML) → json={} e status preservado", async () => {
    const fetchImpl = vi.fn(async () => resposta(503, "<html>oops</html>"));
    const t = transporteFetch({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await t(ENDPOINT_BR, {}, "{}");
    expect(r.status).toBe(503);
    expect(r.json).toEqual({});
  });

  it("erro de rede sobe pro caller (vira falha_transitoria lá em cima)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const t = transporteFetch({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(t(ENDPOINT_BR, {}, "{}")).rejects.toThrow("ECONNRESET");
  });
});

describe("fetcherImagem (um hop)", () => {
  it("3xx → devolve só o Location (não lê corpo)", async () => {
    const fetchImpl = vi.fn(async () =>
      resposta(302, "", { location: "https://shopee.com.br/product/1/2" }),
    );
    const f = fetcherImagem({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await f("https://s.shopee.com.br/abc", "1.2.3.4", 5000);
    expect(r.status).toBe(302);
    expect(r.location).toBe("https://shopee.com.br/product/1/2");
    expect(r.body).toBeUndefined();
  });

  it("200 → lê content-type + body", async () => {
    const fetchImpl = vi.fn(async () =>
      resposta(200, "JPEGBYTES", { "content-type": "image/jpeg" }),
    );
    const f = fetcherImagem({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await f("https://cf.shopee.com.br/x.jpg", "1.2.3.4", 5000);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe("image/jpeg");
    expect(r.body?.toString()).toBe("JPEGBYTES");
  });
});

describe("resolvedorEncurtadoSeguro", () => {
  const dnsPublico = async () => ["1.2.3.4"];

  it("segue o 302 do encurtado e extrai (shopId, itemId)", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("s.shopee.com.br")) {
        return resposta(302, "", { location: "https://shopee.com.br/product/789/1011" });
      }
      return resposta(200, "");
    });
    const r = resolvedorEncurtadoSeguro(
      dnsPublico,
      fetcherImagem({ fetchImpl: fetchImpl as unknown as typeof fetch }),
    );
    const par = await r("https://s.shopee.com.br/AbCdEf");
    expect(par).toEqual({ shopId: 789n, itemId: 1011n });
  });

  it("recusa host fora da allowlist (anti-SSRF)", async () => {
    const r = resolvedorEncurtadoSeguro(dnsPublico, fetcherImagem({ fetchImpl: (async () => resposta(200, "")) as unknown as typeof fetch }));
    await expect(r("https://evil.example.com/x")).rejects.toThrow(/allowlist/);
  });

  it("recusa quando o host resolve pra IP privado (anti-SSRF)", async () => {
    const dnsPrivado = async () => ["169.254.169.254"]; // metadata
    const r = resolvedorEncurtadoSeguro(dnsPrivado, fetcherImagem({ fetchImpl: (async () => resposta(200, "")) as unknown as typeof fetch }));
    await expect(r("https://s.shopee.com.br/AbCdEf")).rejects.toThrow(/privado/);
  });
});
