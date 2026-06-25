import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { decrypt, encrypt, type EncryptedBlob, KEY_BYTES } from "./envelope.js";
import { StaticKeyProvider, keyProviderFromEnv } from "./key-provider.js";

function provider(entries: Record<string, Buffer>, current: string): StaticKeyProvider {
  return new StaticKeyProvider(new Map(Object.entries(entries)), current);
}

const k1 = randomBytes(KEY_BYTES);
const k2 = randomBytes(KEY_BYTES);

describe("encrypt/decrypt round-trip", () => {
  it("decifra de volta o plaintext original (string)", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("segredo-do-chip", keys);
    expect(decrypt(blob, keys).toString("utf8")).toBe("segredo-do-chip");
  });

  it("decifra de volta o plaintext original (Buffer binário)", () => {
    const keys = provider({ k1 }, "k1");
    const original = randomBytes(1024);
    const blob = encrypt(original, keys);
    expect(decrypt(blob, keys).equals(original)).toBe(true);
  });

  it("grava no blob o keyId corrente do provider", () => {
    const keys = provider({ k1, k2 }, "k2");
    expect(encrypt("x", keys).keyId).toBe("k2");
  });

  it("gera IV novo a cada cifragem (mesmo plaintext -> ciphertext distinto)", () => {
    const keys = provider({ k1 }, "k1");
    const a = encrypt("igual", keys);
    const b = encrypt("igual", keys);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(decrypt(a, keys).toString("utf8")).toBe("igual");
    expect(decrypt(b, keys).toString("utf8")).toBe("igual");
  });
});

describe("rotação de chave", () => {
  it("decifra blob antigo pela chave antiga após mudar a corrente", () => {
    // Cifrado quando k1 era a corrente.
    const oldKeys = provider({ k1 }, "k1");
    const blob = encrypt("antigo", oldKeys);
    expect(blob.keyId).toBe("k1");

    // Rotacionou: k2 vira corrente, mas k1 continua no mapa.
    const rotated = provider({ k1, k2 }, "k2");
    expect(decrypt(blob, rotated).toString("utf8")).toBe("antigo");

    // Novas cifragens já usam k2.
    expect(encrypt("novo", rotated).keyId).toBe("k2");
  });

  it("cifragem com keyId explícito sobrescreve a corrente", () => {
    const keys = provider({ k1, k2 }, "k2");
    const blob = encrypt("forcei k1", keys, "k1");
    expect(blob.keyId).toBe("k1");
    expect(decrypt(blob, keys).toString("utf8")).toBe("forcei k1");
  });

  it("falha se a chave do blob foi removida do provider", () => {
    const blob = encrypt("perdido", provider({ k1 }, "k1"));
    const withoutK1 = provider({ k2 }, "k2");
    expect(() => decrypt(blob, withoutK1)).toThrow(/keyId desconhecido/);
  });
});

describe("falhas de autenticação (GCM)", () => {
  it("falha com a chave errada (mesmo keyId, bytes diferentes)", () => {
    const blob = encrypt("segredo", provider({ k1 }, "k1"));
    // Outro provider mapeia "k1" pra uma chave diferente.
    const wrong = provider({ k1: randomBytes(KEY_BYTES) }, "k1");
    expect(() => decrypt(blob, wrong)).toThrow();
  });

  it("falha se o ciphertext foi adulterado", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("intacto", keys);
    const tampered: EncryptedBlob = { ...blob, ciphertext: flipFirstByte(blob.ciphertext) };
    expect(() => decrypt(tampered, keys)).toThrow();
  });

  it("falha se o authTag foi adulterado", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("intacto", keys);
    const tampered: EncryptedBlob = { ...blob, authTag: flipFirstByte(blob.authTag) };
    expect(() => decrypt(tampered, keys)).toThrow();
  });

  it("falha se o IV foi adulterado", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("intacto", keys);
    const tampered: EncryptedBlob = { ...blob, iv: flipFirstByte(blob.iv) };
    expect(() => decrypt(tampered, keys)).toThrow();
  });
});

describe("StaticKeyProvider validação", () => {
  it("rejeita chave de tamanho errado", () => {
    expect(() => provider({ bad: randomBytes(16) }, "bad")).toThrow(/AES-256/);
  });

  it("rejeita mapa vazio", () => {
    expect(() => new StaticKeyProvider(new Map(), "x")).toThrow(/ao menos uma key/);
  });

  it("rejeita currentKeyId ausente do mapa", () => {
    expect(() => provider({ k1 }, "k9")).toThrow(/não está no map/);
  });

  it("lista os keyIds conhecidos", () => {
    expect(new Set(provider({ k1, k2 }, "k1").keyIds())).toEqual(new Set(["k1", "k2"]));
  });
});

describe("keyProviderFromEnv", () => {
  it("constrói a partir de KMS_KEYS com uma chave (corrente implícita)", () => {
    const env = { KMS_KEYS: JSON.stringify({ k1: k1.toString("base64") }) };
    const keys = keyProviderFromEnv(env as NodeJS.ProcessEnv);
    expect(keys.currentKeyId()).toBe("k1");
    const blob = encrypt("via env", keys);
    expect(decrypt(blob, keys).toString("utf8")).toBe("via env");
  });

  it("exige KMS_CURRENT_KEY_ID quando há múltiplas chaves", () => {
    const env = {
      KMS_KEYS: JSON.stringify({ k1: k1.toString("base64"), k2: k2.toString("base64") }),
    };
    expect(() => keyProviderFromEnv(env as NodeJS.ProcessEnv)).toThrow(/KMS_CURRENT_KEY_ID/);
  });

  it("respeita KMS_CURRENT_KEY_ID", () => {
    const env = {
      KMS_KEYS: JSON.stringify({ k1: k1.toString("base64"), k2: k2.toString("base64") }),
      KMS_CURRENT_KEY_ID: "k2",
    };
    expect(keyProviderFromEnv(env as NodeJS.ProcessEnv).currentKeyId()).toBe("k2");
  });

  it("falha sem KMS_KEYS", () => {
    expect(() => keyProviderFromEnv({} as NodeJS.ProcessEnv)).toThrow(/KMS_KEYS não definido/);
  });

  it("falha com base64 de tamanho errado", () => {
    const env = { KMS_KEYS: JSON.stringify({ k1: randomBytes(8).toString("base64") }) };
    expect(() => keyProviderFromEnv(env as NodeJS.ProcessEnv)).toThrow(/esperado 32/);
  });
});

/** Inverte o 1º byte de um Buffer codificado em base64. */
function flipFirstByte(b64: string): string {
  const buf = Buffer.from(b64, "base64");
  buf[0] = buf[0]! ^ 0xff;
  return buf.toString("base64");
}
