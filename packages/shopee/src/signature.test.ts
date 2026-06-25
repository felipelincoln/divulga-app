// Assinatura SHA256(AppId+Timestamp+Payload+Secret) — mecânica REAL.

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { signRequest, computeSignature } from "./signature.js";

const MAT = { appId: "APP123", appSecret: "s3cr3t" };

describe("signRequest", () => {
  it("is SHA256(AppId+Timestamp+Payload+Secret) in hex — NOT HMAC", () => {
    const payload = '{"query":"{x}"}';
    const ass = signRequest(MAT, payload, 1_700_000_000_000);
    const esperado = createHash("sha256")
      .update(`${MAT.appId}${ass.timestamp}${payload}${MAT.appSecret}`, "utf8")
      .digest("hex");
    expect(ass.signature).toBe(esperado);
  });

  it("timestamp is Unix in SECONDS (not ms)", () => {
    const ass = signRequest(MAT, "{}", 1_700_000_000_000);
    expect(ass.timestamp).toBe(1_700_000_000);
  });

  it("builds the Authorization header in Credential/Timestamp/Signature format", () => {
    const ass = signRequest(MAT, "{}", 1_700_000_000_000);
    expect(ass.headers.Authorization).toBe(
      `SHA256 Credential=${MAT.appId}, Timestamp=${ass.timestamp}, Signature=${ass.signature}`,
    );
    expect(ass.headers["Content-Type"]).toBe("application/json");
  });

  it("returns the SAME signed payload (anti re-serialization → Invalid Signature)", () => {
    const payload = '{"a":1,"b":2}';
    const ass = signRequest(MAT, payload, 1);
    expect(ass.payload).toBe(payload); // byte-a-byte
  });

  it("the secret changes the signature (and does not leak in the header)", () => {
    const a = signRequest({ appId: "X", appSecret: "k1" }, "{}", 1);
    const b = signRequest({ appId: "X", appSecret: "k2" }, "{}", 1);
    expect(a.signature).not.toBe(b.signature);
    expect(a.headers.Authorization).not.toContain("k1");
  });

  it("computeSignature reproduces the signature (same base)", () => {
    const payload = "{}";
    const ass = signRequest(MAT, payload, 42_000);
    expect(computeSignature(MAT, ass.timestamp, payload)).toBe(ass.signature);
  });
});
