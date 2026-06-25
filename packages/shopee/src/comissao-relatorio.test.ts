// Relatório de comissão — montagem do body + parse/paginação do node (REAL, sem
// rede). O `Transporte` é injetado: provamos que `puxarRelatorioComissao` assina
// com as chaves da conta, pagina por scrollId e normaliza p/ ConversionShopee.

import { describe, expect, it } from "vitest";

import { bodyConversionReport, bodyValidatedReport } from "./graphql.js";
import { createRealShopeeClient } from "./real-client.js";
import type { HttpResponse, Transport } from "./real-client.js";
import { TokenBucket } from "./token-bucket.js";
import type { DnsResolver, Fetcher } from "./anti-ssrf.js";

const CENTRAL = { appId: "CENTRAL", appSecret: "central-secret" };
const CHAVES_CONTA = { appId: "CONTA", appSecret: "conta-secret" };

const dnsNoop: DnsResolver = async () => ["1.2.3.4"];
const fetchNoop: Fetcher = async () => ({ status: 200, body: Buffer.from("") });

function clienteComConta(transport: Transport) {
  return createRealShopeeClient({
    central: CENTRAL,
    accountKeys: CHAVES_CONTA,
    accountKeysState: "ativa",
    transport,
    tokenBucket: new TokenBucket({
      globalCapacity: 100,
      globalRefillPerSec: 100,
      perAccountCapacity: 100,
      perAccountRefillPerSec: 100,
    }),
    dns: dnsNoop,
    fetchImage: fetchNoop,
  });
}

describe("bodyConversionReport / bodyValidatedReport", () => {
  it("conversionReport: janela em segundos, sem scrollId na 1ª página", () => {
    const body = bodyConversionReport(1000, 2000);
    const q = JSON.parse(body).query as string;
    expect(q).toContain("purchaseTimeStart:1000");
    expect(q).toContain("purchaseTimeEnd:2000");
    expect(q).toContain("conversionReport");
    expect(q).not.toContain("scrollId:");
  });

  it("inclui o scrollId (entre aspas) nas páginas seguintes", () => {
    const q = JSON.parse(bodyConversionReport(1, 2, "CURSOR99")).query as string;
    expect(q).toContain('scrollId:"CURSOR99"');
  });

  it("validatedReport NÃO tem janela de tempo (só limit/scrollId)", () => {
    const q = JSON.parse(bodyValidatedReport()).query as string;
    expect(q).toContain("validatedReport");
    expect(q).toContain("limit:500");
    expect(q).toContain("totalCommission");
    // sem janela de tempo e sem o campo inexistente validatedCommission.
    expect(q).not.toContain("purchaseTimeStart");
    expect(q).not.toContain("purchaseTimeEnd");
    expect(q).not.toContain("validatedCommission");
    expect(q).not.toContain("scrollId:");
  });

  it("validatedReport inclui o scrollId (entre aspas) nas páginas seguintes", () => {
    const q = JSON.parse(bodyValidatedReport("CURSOR99")).query as string;
    expect(q).toContain('scrollId:"CURSOR99"');
  });
});

describe("puxarRelatorioComissao — parse + paginação", () => {
  it("normaliza nodes ao-vivo em ConversionShopee (receitaValidada null)", async () => {
    const resp: HttpResponse = {
      status: 200,
      json: {
        data: {
          conversionReport: {
            nodes: [
              { conversionId: "c1", utmContent: "camp1-grp1", totalCommission: "12.34" },
              { conversionId: "c2", utmContent: "camp1-grp2", totalCommission: "0.50" },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    };
    const cli = clienteComConta(async () => resp);
    const out = await cli.account!.pullCommissionReport({
      since: new Date(0),
      until: new Date(2_000_000),
      mode: "ao_vivo",
    });
    expect(out).toEqual([
      { conversionId: "c1", utmContent: "camp1-grp1", liveRevenue: 12.34, validatedRevenue: null },
      { conversionId: "c2", utmContent: "camp1-grp2", liveRevenue: 0.5, validatedRevenue: null },
    ]);
  });

  it("segue o scrollId até hasNextPage=false (paginação)", async () => {
    const paginas: HttpResponse[] = [
      {
        status: 200,
        json: {
          data: {
            conversionReport: {
              nodes: [{ conversionId: "a", utmContent: "x-y", totalCommission: "1" }],
              pageInfo: { hasNextPage: true, scrollId: "P2" },
            },
          },
        },
      },
      {
        status: 200,
        json: {
          data: {
            conversionReport: {
              nodes: [{ conversionId: "b", utmContent: "x-z", totalCommission: "2" }],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    ];
    const payloads: string[] = [];
    let i = 0;
    const cli = clienteComConta(async (_e, _h, payload) => {
      payloads.push(payload);
      return paginas[i++]!;
    });
    const out = await cli.account!.pullCommissionReport({
      since: new Date(0),
      until: new Date(1000),
      mode: "ao_vivo",
    });
    expect(out.map((c) => c.conversionId)).toEqual(["a", "b"]);
    // a 2ª chamada carrega o scrollId da 1ª página.
    expect(payloads[1]).toContain('scrollId:\\"P2\\"');
  });

  it("validado: receitaValidada vem de totalCommission (não há validatedCommission)", async () => {
    const resp: HttpResponse = {
      status: 200,
      json: {
        data: {
          validatedReport: {
            nodes: [{ conversionId: "v1", utmContent: "c-g", totalCommission: "9.00" }],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    };
    const payloads: string[] = [];
    const cli = clienteComConta(async (_e, _h, payload) => {
      payloads.push(payload);
      return resp;
    });
    const out = await cli.account!.pullCommissionReport({
      since: new Date(0),
      until: new Date(1000),
      mode: "validado",
    });
    expect(out[0]).toMatchObject({ conversionId: "v1", validatedRevenue: 9, liveRevenue: 9 });
    // o body validado não manda janela de tempo.
    expect(payloads[0]).not.toContain("purchaseTimeStart");
  });

  it("assina com as chaves DA CONTA (Authorization carrega o appId da conta)", async () => {
    const headersVistos: Record<string, string>[] = [];
    const cli = clienteComConta(async (_e, headers) => {
      headersVistos.push(headers);
      return {
        status: 200,
        json: { data: { conversionReport: { nodes: [], pageInfo: { hasNextPage: false } } } },
      };
    });
    await cli.account!.pullCommissionReport({ since: new Date(0), until: new Date(1), mode: "ao_vivo" });
    expect(headersVistos[0]!.Authorization).toContain(`Credential=${CHAVES_CONTA.appId}`);
  });

  it("5xx → erro transitório (não falha de chave)", async () => {
    const cli = clienteComConta(async () => ({ status: 502, json: {} }));
    await expect(
      cli.account!.pullCommissionReport({ since: new Date(0), until: new Date(1), mode: "ao_vivo" }),
    ).rejects.toMatchObject({ kind: "erro_transitorio" });
  });
});
