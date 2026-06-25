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
  it("decrypts back to the original plaintext (string)", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("segredo-do-chip", keys);
    expect(decrypt(blob, keys).toString("utf8")).toBe("segredo-do-chip");
  });

  it("decrypts back to the original plaintext (binary Buffer)", () => {
    const keys = provider({ k1 }, "k1");
    const original = randomBytes(1024);
    const blob = encrypt(original, keys);
    expect(decrypt(blob, keys).equals(original)).toBe(true);
  });

  it("records the provider's current keyId in the blob", () => {
    const keys = provider({ k1, k2 }, "k2");
    expect(encrypt("x", keys).keyId).toBe("k2");
  });

  it("generates a fresh IV per encryption (same plaintext -> distinct ciphertext)", () => {
    const keys = provider({ k1 }, "k1");
    const a = encrypt("igual", keys);
    const b = encrypt("igual", keys);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(decrypt(a, keys).toString("utf8")).toBe("igual");
    expect(decrypt(b, keys).toString("utf8")).toBe("igual");
  });
});

describe("key rotation", () => {
  it("decrypts an old blob with the old key after changing the current one", () => {
    // Encrypted when k1 was the current key.
    const oldKeys = provider({ k1 }, "k1");
    const blob = encrypt("antigo", oldKeys);
    expect(blob.keyId).toBe("k1");

    // Rotated: k2 becomes current, but k1 stays in the map.
    const rotated = provider({ k1, k2 }, "k2");
    expect(decrypt(blob, rotated).toString("utf8")).toBe("antigo");

    // New encryptions already use k2.
    expect(encrypt("novo", rotated).keyId).toBe("k2");
  });

  it("encryption with an explicit keyId overrides the current one", () => {
    const keys = provider({ k1, k2 }, "k2");
    const blob = encrypt("forcei k1", keys, "k1");
    expect(blob.keyId).toBe("k1");
    expect(decrypt(blob, keys).toString("utf8")).toBe("forcei k1");
  });

  it("fails if the blob's key was removed from the provider", () => {
    const blob = encrypt("perdido", provider({ k1 }, "k1"));
    const withoutK1 = provider({ k2 }, "k2");
    expect(() => decrypt(blob, withoutK1)).toThrow(/unknown keyId/);
  });
});

describe("authentication failures (GCM)", () => {
  it("fails with the wrong key (same keyId, different bytes)", () => {
    const blob = encrypt("segredo", provider({ k1 }, "k1"));
    // Another provider maps "k1" to a different key.
    const wrong = provider({ k1: randomBytes(KEY_BYTES) }, "k1");
    expect(() => decrypt(blob, wrong)).toThrow();
  });

  it("fails if the ciphertext was tampered with", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("intacto", keys);
    const tampered: EncryptedBlob = { ...blob, ciphertext: flipFirstByte(blob.ciphertext) };
    expect(() => decrypt(tampered, keys)).toThrow();
  });

  it("fails if the authTag was tampered with", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("intacto", keys);
    const tampered: EncryptedBlob = { ...blob, authTag: flipFirstByte(blob.authTag) };
    expect(() => decrypt(tampered, keys)).toThrow();
  });

  it("fails if the IV was tampered with", () => {
    const keys = provider({ k1 }, "k1");
    const blob = encrypt("intacto", keys);
    const tampered: EncryptedBlob = { ...blob, iv: flipFirstByte(blob.iv) };
    expect(() => decrypt(tampered, keys)).toThrow();
  });
});

describe("StaticKeyProvider validation", () => {
  it("rejects a key of the wrong size", () => {
    expect(() => provider({ bad: randomBytes(16) }, "bad")).toThrow(/AES-256/);
  });

  it("rejects an empty map", () => {
    expect(() => new StaticKeyProvider(new Map(), "x")).toThrow(/at least one key/);
  });

  it("rejects a currentKeyId missing from the map", () => {
    expect(() => provider({ k1 }, "k9")).toThrow(/is not in the key map/);
  });

  it("lists the known keyIds", () => {
    expect(new Set(provider({ k1, k2 }, "k1").keyIds())).toEqual(new Set(["k1", "k2"]));
  });
});

describe("keyProviderFromEnv", () => {
  it("builds from KMS_KEYS with a single key (implicit current)", () => {
    const env = { KMS_KEYS: JSON.stringify({ k1: k1.toString("base64") }) };
    const keys = keyProviderFromEnv(env as NodeJS.ProcessEnv);
    expect(keys.currentKeyId()).toBe("k1");
    const blob = encrypt("via env", keys);
    expect(decrypt(blob, keys).toString("utf8")).toBe("via env");
  });

  it("requires KMS_CURRENT_KEY_ID when there are multiple keys", () => {
    const env = {
      KMS_KEYS: JSON.stringify({ k1: k1.toString("base64"), k2: k2.toString("base64") }),
    };
    expect(() => keyProviderFromEnv(env as NodeJS.ProcessEnv)).toThrow(/KMS_CURRENT_KEY_ID/);
  });

  it("honors KMS_CURRENT_KEY_ID", () => {
    const env = {
      KMS_KEYS: JSON.stringify({ k1: k1.toString("base64"), k2: k2.toString("base64") }),
      KMS_CURRENT_KEY_ID: "k2",
    };
    expect(keyProviderFromEnv(env as NodeJS.ProcessEnv).currentKeyId()).toBe("k2");
  });

  it("fails without KMS_KEYS", () => {
    expect(() => keyProviderFromEnv({} as NodeJS.ProcessEnv)).toThrow(/KMS_KEYS not defined/);
  });

  it("fails with a base64 of the wrong size", () => {
    const env = { KMS_KEYS: JSON.stringify({ k1: randomBytes(8).toString("base64") }) };
    expect(() => keyProviderFromEnv(env as NodeJS.ProcessEnv)).toThrow(/expected 32/);
  });
});

/** Flips the 1st byte of a base64-encoded Buffer. */
function flipFirstByte(b64: string): string {
  const buf = Buffer.from(b64, "base64");
  buf[0] = buf[0]! ^ 0xff;
  return buf.toString("base64");
}
