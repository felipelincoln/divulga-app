// Health-check probe for the ACCOUNT's keys — REAL classification (no network).
//
// The `Transport` is injected: we prove the probe signs with the account's keys
// and DERIVES the credential's real state from the response (200/10035/sign/5xx/network).

import { describe, expect, it, vi } from "vitest";

import { bodyHealthProbe, probeAccountKeys } from "./health.js";
import type { HttpResponse, Transport } from "./real-client.js";

const KEYS = { appId: "APPCONTA", appSecret: "segredo-da-conta" };

/** Fake transport that returns a fixed response and captures what it received. */
function fixedTransport(resp: HttpResponse | (() => Promise<never>)) {
  const calls: Array<{ endpoint: string; headers: Record<string, string>; payload: string }> = [];
  const t: Transport = async (endpoint, headers, payload) => {
    calls.push({ endpoint, headers, payload });
    if (typeof resp === "function") return resp();
    return resp;
  };
  return { t, calls };
}

describe("bodyHealthProbe", () => {
  it("is a fixed JSON body (signable byte-by-byte)", () => {
    expect(bodyHealthProbe()).toBe(bodyHealthProbe());
    expect(JSON.parse(bodyHealthProbe())).toHaveProperty("query");
  });
});

describe("probeAccountKeys — classifies the real state", () => {
  it("200 + data (no errors) → active", async () => {
    const { t } = fixedTransport({ status: 200, json: { data: { shopeeOfferV2: { nodes: [] } } } });
    expect(await probeAccountKeys(KEYS, t)).toBe("active");
  });

  it("error 10035 (Open API not approved) → no_access", async () => {
    const { t } = fixedTransport({
      status: 200,
      json: { errors: [{ extensions: { code: 10035 } }] },
    });
    expect(await probeAccountKeys(KEYS, t)).toBe("no_access");
  });

  it("signature error (10020/10024) → invalid", async () => {
    const { t: t1 } = fixedTransport({ status: 200, json: { errors: [{ extensions: { code: 10020 } }] } });
    expect(await probeAccountKeys(KEYS, t1)).toBe("invalid");
    const { t: t2 } = fixedTransport({ status: 200, json: { errors: [{ extensions: { code: 10024 } }] } });
    expect(await probeAccountKeys(KEYS, t2)).toBe("invalid");
  });

  it("other auth codes → invalid", async () => {
    const { t } = fixedTransport({ status: 200, json: { errors: [{ extensions: { code: 99999 } }] } });
    expect(await probeAccountKeys(KEYS, t)).toBe("invalid");
  });

  it("5xx → null (transient: does NOT downgrade)", async () => {
    const { t } = fixedTransport({ status: 503, json: {} });
    expect(await probeAccountKeys(KEYS, t)).toBeNull();
  });

  it("network (throw) → null (transient: does NOT downgrade)", async () => {
    const { t } = fixedTransport(() => Promise.reject(new Error("ECONNRESET")));
    expect(await probeAccountKeys(KEYS, t)).toBeNull();
  });

  it("signs with the ACCOUNT's keys (Authorization carries the account's appId)", async () => {
    const { t, calls } = fixedTransport({ status: 200, json: { data: {} } });
    await probeAccountKeys(KEYS, t, 1_700_000_000_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.Authorization).toContain(`Credential=${KEYS.appId}`);
    // the payload sent is EXACTLY the probe body (signed byte-by-byte).
    expect(calls[0]!.payload).toBe(bodyHealthProbe());
  });

  it("uses the injected clock for the timestamp (~5min window)", async () => {
    const spy = vi.fn<[], number>();
    const { t, calls } = fixedTransport({ status: 200, json: { data: {} } });
    await probeAccountKeys(KEYS, t, 1_700_000_000_000);
    expect(calls[0]!.headers.Authorization).toContain("Timestamp=1700000000");
    void spy;
  });
});
