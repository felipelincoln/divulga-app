// Sonda de health-check das chaves DA CONTA — classificação REAL (sem rede).
//
// O `Transporte` é injetado: provamos que a sonda assina com as chaves da conta
// e DERIVA o estado real da credencial pela resposta (200/10035/sign/5xx/rede).

import { describe, expect, it, vi } from "vitest";

import { bodyHealthProbe, sondarChavesConta } from "./health.js";
import type { RespostaHttp, Transporte } from "./real-client.js";

const CHAVES = { appId: "APPCONTA", appSecret: "segredo-da-conta" };

/** Transporte fake que devolve uma resposta fixa e captura o que recebeu. */
function transporteFixo(resp: RespostaHttp | (() => Promise<never>)) {
  const calls: Array<{ endpoint: string; headers: Record<string, string>; payload: string }> = [];
  const t: Transporte = async (endpoint, headers, payload) => {
    calls.push({ endpoint, headers, payload });
    if (typeof resp === "function") return resp();
    return resp;
  };
  return { t, calls };
}

describe("bodyHealthProbe", () => {
  it("é um body JSON fixo (assinável byte-a-byte)", () => {
    expect(bodyHealthProbe()).toBe(bodyHealthProbe());
    expect(JSON.parse(bodyHealthProbe())).toHaveProperty("query");
  });
});

describe("sondarChavesConta — classifica o estado real", () => {
  it("200 + data (sem erros) → ativa", async () => {
    const { t } = transporteFixo({ status: 200, json: { data: { shopeeOfferV2: { nodes: [] } } } });
    expect(await sondarChavesConta(CHAVES, t)).toBe("ativa");
  });

  it("erro 10035 (Open API não aprovada) → sem_acesso", async () => {
    const { t } = transporteFixo({
      status: 200,
      json: { errors: [{ extensions: { code: 10035 } }] },
    });
    expect(await sondarChavesConta(CHAVES, t)).toBe("sem_acesso");
  });

  it("erro de assinatura (10020/10024) → invalida", async () => {
    const { t: t1 } = transporteFixo({ status: 200, json: { errors: [{ extensions: { code: 10020 } }] } });
    expect(await sondarChavesConta(CHAVES, t1)).toBe("invalida");
    const { t: t2 } = transporteFixo({ status: 200, json: { errors: [{ extensions: { code: 10024 } }] } });
    expect(await sondarChavesConta(CHAVES, t2)).toBe("invalida");
  });

  it("outros códigos de auth → invalida", async () => {
    const { t } = transporteFixo({ status: 200, json: { errors: [{ extensions: { code: 99999 } }] } });
    expect(await sondarChavesConta(CHAVES, t)).toBe("invalida");
  });

  it("5xx → null (transitório: NÃO rebaixa)", async () => {
    const { t } = transporteFixo({ status: 503, json: {} });
    expect(await sondarChavesConta(CHAVES, t)).toBeNull();
  });

  it("rede (throw) → null (transitório: NÃO rebaixa)", async () => {
    const { t } = transporteFixo(() => Promise.reject(new Error("ECONNRESET")));
    expect(await sondarChavesConta(CHAVES, t)).toBeNull();
  });

  it("assina com as chaves DA CONTA (Authorization carrega o appId da conta)", async () => {
    const { t, calls } = transporteFixo({ status: 200, json: { data: {} } });
    await sondarChavesConta(CHAVES, t, 1_700_000_000_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.Authorization).toContain(`Credential=${CHAVES.appId}`);
    // o payload enviado é EXATAMENTE o body da sonda (assinado byte-a-byte).
    expect(calls[0]!.payload).toBe(bodyHealthProbe());
  });

  it("usa o relógio injetado p/ o timestamp (janela ~5min)", async () => {
    const spy = vi.fn<[], number>();
    const { t, calls } = transporteFixo({ status: 200, json: { data: {} } });
    await sondarChavesConta(CHAVES, t, 1_700_000_000_000);
    expect(calls[0]!.headers.Authorization).toContain("Timestamp=1700000000");
    void spy;
  });
});
