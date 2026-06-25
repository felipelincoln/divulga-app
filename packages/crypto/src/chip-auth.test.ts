import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { KEY_BYTES } from "./envelope.js";
import { StaticKeyProvider } from "./key-provider.js";
import { decryptChipAuth, encryptChipAuth } from "./chip-auth.js";
import {
  deserializeWithBuffers,
  serializeWithBuffers,
  type ChipAuthState,
} from "./buffer-json.js";

const keys = new StaticKeyProvider(new Map([["k1", randomBytes(KEY_BYTES)]]), "k1");

/** Baileys-style auth-state: `{creds, keys}` full of nested Buffers. */
function fakeAuthState(): ChipAuthState {
  return {
    creds: {
      noiseKey: { private: randomBytes(32), public: randomBytes(32) },
      signedIdentityKey: { private: randomBytes(32), public: randomBytes(32) },
      registrationId: 12345,
      advSecretKey: randomBytes(32).toString("base64"),
      me: { id: "5511999999999@s.whatsapp.net", name: "chip-1" },
      account: { details: randomBytes(20), accountSignature: randomBytes(64) },
    },
    keys: {
      "pre-key": { "1": randomBytes(32), "2": randomBytes(32) },
      session: { "5511888888888@s.whatsapp.net": randomBytes(128) },
    },
  };
}

describe("BufferJSON-like round-trip", () => {
  it("preserves nested Buffers through the round-trip", () => {
    const state = fakeAuthState();
    const restored = deserializeWithBuffers<ChipAuthState>(serializeWithBuffers(state));
    const creds = restored.creds as Record<string, any>;
    expect(Buffer.isBuffer(creds.noiseKey.private)).toBe(true);
    expect(creds.noiseKey.private.equals((state.creds as any).noiseKey.private)).toBe(true);
    expect(creds.registrationId).toBe(12345);
    expect(creds.me.id).toBe("5511999999999@s.whatsapp.net");
  });

  it("converts Uint8Array to Buffer on deserialization", () => {
    const json = serializeWithBuffers({ k: new Uint8Array([1, 2, 3, 4]) });
    const out = deserializeWithBuffers<{ k: Buffer }>(json);
    expect(Buffer.isBuffer(out.k)).toBe(true);
    expect([...out.k]).toEqual([1, 2, 3, 4]);
  });
});

describe("encryptChipAuth/decryptChipAuth", () => {
  it("encrypts and decrypts the auth-state preserving Buffers", () => {
    const state = fakeAuthState();
    const blob = encryptChipAuth(state, keys);
    const restored = decryptChipAuth(blob, keys);

    const orig = state.creds as Record<string, any>;
    const got = restored.creds as Record<string, any>;
    expect(got.signedIdentityKey.public.equals(orig.signedIdentityKey.public)).toBe(true);
    expect(got.account.accountSignature.equals(orig.account.accountSignature)).toBe(true);

    const origKeys = state.keys as Record<string, any>;
    const gotKeys = restored.keys as Record<string, any>;
    expect(gotKeys["pre-key"]["1"].equals(origKeys["pre-key"]["1"])).toBe(true);
    expect(
      gotKeys.session["5511888888888@s.whatsapp.net"].equals(
        origKeys.session["5511888888888@s.whatsapp.net"],
      ),
    ).toBe(true);
  });

  it("the encrypted blob does not leak the plaintext", () => {
    const state = fakeAuthState();
    const blob = encryptChipAuth(state, keys);
    expect(blob.ciphertext).not.toContain("whatsapp.net");
    expect(blob.ciphertext).not.toContain("chip-1");
  });
});
