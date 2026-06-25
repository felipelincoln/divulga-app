// Commission report — body assembly + node parse/pagination (REAL, no network).
// The `Transport` is injected: we prove that `pullCommissionReport` signs with the
// account's keys, paginates by scrollId and normalizes to ShopeeConversion.

import { describe, expect, it } from "vitest";

import { bodyConversionReport, bodyValidatedReport } from "./graphql.js";
import { createRealShopeeClient } from "./real-client.js";
import type { HttpResponse, Transport } from "./real-client.js";
import { TokenBucket } from "./token-bucket.js";
import type { DnsResolver, Fetcher } from "./anti-ssrf.js";

const CENTRAL = { appId: "CENTRAL", appSecret: "central-secret" };
const ACCOUNT_KEYS = { appId: "CONTA", appSecret: "conta-secret" };

const dnsNoop: DnsResolver = async () => ["1.2.3.4"];
const fetchNoop: Fetcher = async () => ({ status: 200, body: Buffer.from("") });

function clientWithAccount(transport: Transport) {
  return createRealShopeeClient({
    central: CENTRAL,
    accountKeys: ACCOUNT_KEYS,
    accountKeysState: "active",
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
  it("conversionReport: window in seconds, no scrollId on the 1st page", () => {
    const body = bodyConversionReport(1000, 2000);
    const q = JSON.parse(body).query as string;
    expect(q).toContain("purchaseTimeStart:1000");
    expect(q).toContain("purchaseTimeEnd:2000");
    expect(q).toContain("conversionReport");
    expect(q).not.toContain("scrollId:");
  });

  it("includes the scrollId (quoted) on subsequent pages", () => {
    const q = JSON.parse(bodyConversionReport(1, 2, "CURSOR99")).query as string;
    expect(q).toContain('scrollId:"CURSOR99"');
  });

  it("validatedReport has NO time window (only limit/scrollId)", () => {
    const q = JSON.parse(bodyValidatedReport()).query as string;
    expect(q).toContain("validatedReport");
    expect(q).toContain("limit:500");
    expect(q).toContain("totalCommission");
    // no time window and no nonexistent validatedCommission field.
    expect(q).not.toContain("purchaseTimeStart");
    expect(q).not.toContain("purchaseTimeEnd");
    expect(q).not.toContain("validatedCommission");
    expect(q).not.toContain("scrollId:");
  });

  it("validatedReport includes the scrollId (quoted) on subsequent pages", () => {
    const q = JSON.parse(bodyValidatedReport("CURSOR99")).query as string;
    expect(q).toContain('scrollId:"CURSOR99"');
  });
});

describe("pullCommissionReport — parse + pagination", () => {
  it("normalizes live nodes into ShopeeConversion (validatedRevenue null)", async () => {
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
    const cli = clientWithAccount(async () => resp);
    const out = await cli.account!.pullCommissionReport({
      since: new Date(0),
      until: new Date(2_000_000),
      mode: "live",
    });
    expect(out).toEqual([
      { conversionId: "c1", utmContent: "camp1-grp1", liveRevenue: 12.34, validatedRevenue: null },
      { conversionId: "c2", utmContent: "camp1-grp2", liveRevenue: 0.5, validatedRevenue: null },
    ]);
  });

  it("follows the scrollId until hasNextPage=false (pagination)", async () => {
    const pages: HttpResponse[] = [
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
    const cli = clientWithAccount(async (_e, _h, payload) => {
      payloads.push(payload);
      return pages[i++]!;
    });
    const out = await cli.account!.pullCommissionReport({
      since: new Date(0),
      until: new Date(1000),
      mode: "live",
    });
    expect(out.map((c) => c.conversionId)).toEqual(["a", "b"]);
    // the 2nd call carries the scrollId from the 1st page.
    expect(payloads[1]).toContain('scrollId:\\"P2\\"');
  });

  it("validated: validatedRevenue comes from totalCommission (there is no validatedCommission)", async () => {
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
    const cli = clientWithAccount(async (_e, _h, payload) => {
      payloads.push(payload);
      return resp;
    });
    const out = await cli.account!.pullCommissionReport({
      since: new Date(0),
      until: new Date(1000),
      mode: "validado",
    });
    expect(out[0]).toMatchObject({ conversionId: "v1", validatedRevenue: 9, liveRevenue: 9 });
    // the validated body does not send a time window.
    expect(payloads[0]).not.toContain("purchaseTimeStart");
  });

  it("signs with the ACCOUNT keys (Authorization carries the account's appId)", async () => {
    const headersSeen: Record<string, string>[] = [];
    const cli = clientWithAccount(async (_e, headers) => {
      headersSeen.push(headers);
      return {
        status: 200,
        json: { data: { conversionReport: { nodes: [], pageInfo: { hasNextPage: false } } } },
      };
    });
    await cli.account!.pullCommissionReport({ since: new Date(0), until: new Date(1), mode: "live" });
    expect(headersSeen[0]!.Authorization).toContain(`Credential=${ACCOUNT_KEYS.appId}`);
  });

  it("5xx → transient error (not a key failure)", async () => {
    const cli = clientWithAccount(async () => ({ status: 502, json: {} }));
    await expect(
      cli.account!.pullCommissionReport({ since: new Date(0), until: new Date(1), mode: "live" }),
    ).rejects.toMatchObject({ kind: "transient_error" });
  });
});
