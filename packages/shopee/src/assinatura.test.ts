// Assinatura SHA256(AppId+Timestamp+Payload+Secret) — mecânica REAL.

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { assinarRequisicao, calcularSignature } from "./assinatura.js";

const MAT = { appId: "APP123", appSecret: "s3cr3t" };

describe("assinarRequisicao", () => {
  it("é SHA256(AppId+Timestamp+Payload+Secret) em hex — NÃO HMAC", () => {
    const payload = '{"query":"{x}"}';
    const ass = assinarRequisicao(MAT, payload, 1_700_000_000_000);
    const esperado = createHash("sha256")
      .update(`${MAT.appId}${ass.timestamp}${payload}${MAT.appSecret}`, "utf8")
      .digest("hex");
    expect(ass.signature).toBe(esperado);
  });

  it("timestamp é Unix em SEGUNDOS (não ms)", () => {
    const ass = assinarRequisicao(MAT, "{}", 1_700_000_000_000);
    expect(ass.timestamp).toBe(1_700_000_000);
  });

  it("monta o header Authorization no formato Credential/Timestamp/Signature", () => {
    const ass = assinarRequisicao(MAT, "{}", 1_700_000_000_000);
    expect(ass.headers.Authorization).toBe(
      `SHA256 Credential=${MAT.appId}, Timestamp=${ass.timestamp}, Signature=${ass.signature}`,
    );
    expect(ass.headers["Content-Type"]).toBe("application/json");
  });

  it("devolve o MESMO payload assinado (anti re-serialização → Invalid Signature)", () => {
    const payload = '{"a":1,"b":2}';
    const ass = assinarRequisicao(MAT, payload, 1);
    expect(ass.payload).toBe(payload); // byte-a-byte
  });

  it("o secret muda a assinatura (e não vaza no header)", () => {
    const a = assinarRequisicao({ appId: "X", appSecret: "k1" }, "{}", 1);
    const b = assinarRequisicao({ appId: "X", appSecret: "k2" }, "{}", 1);
    expect(a.signature).not.toBe(b.signature);
    expect(a.headers.Authorization).not.toContain("k1");
  });

  it("calcularSignature reproduz a assinatura (mesma base)", () => {
    const payload = "{}";
    const ass = assinarRequisicao(MAT, payload, 42_000);
    expect(calcularSignature(MAT, ass.timestamp, payload)).toBe(ass.signature);
  });
});
