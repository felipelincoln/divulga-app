// AES-256-GCM envelope encryption (node:crypto only, zero external deps).
//
// The secret (chip auth, Shopee keys) is encrypted at rest. Each blob carries the
// `keyId` of the key that encrypted it — so key rotation decrypts an old blob with
// the key stored in the blob itself, without losing the secret.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { KeyProvider } from "./key-provider.js";

/** Size of the GCM IV (nonce) in bytes. 96 bits is the recommended value for AES-GCM. */
export const IV_BYTES = 12;
/** Size of the GCM authTag in bytes (128 bits). */
export const AUTH_TAG_BYTES = 16;
/** Size of the AES-256 key in bytes. */
export const KEY_BYTES = 32;

const ALGORITHM = "aes-256-gcm";

/**
 * Encrypted blob ready to persist. All binary fields are base64 so they can travel
 * / be stored as text (a `text`/`jsonb` column in Postgres).
 */
export interface EncryptedBlob {
  /** Ciphertext, base64. */
  ciphertext: string;
  /** GCM nonce, base64. */
  iv: string;
  /** GCM authentication tag, base64. */
  authTag: string;
  /** Id of the key that encrypted this blob (for rotation). */
  keyId: string;
}

/**
 * Encrypts `plaintext` with AES-256-GCM. If `keyId` is omitted, uses the provider's
 * current key (the target of new writes). The resolved `keyId` is stored in the
 * blob to decrypt later, even after rotation.
 */
export function encrypt(
  plaintext: Buffer | string,
  keys: KeyProvider,
  keyId?: string,
): EncryptedBlob {
  const resolvedKeyId = keyId ?? keys.currentKeyId();
  const key = keys.getKey(resolvedKeyId);
  assertKeyLength(key, resolvedKeyId);

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const data = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    keyId: resolvedKeyId,
  };
}

/**
 * Decrypts an `EncryptedBlob`. Resolves the key by the `keyId` written in the blob
 * (transparent rotation). Throws if the key is unknown, if the key is the wrong
 * one, or if the ciphertext/iv/tag have been tampered with (GCM fails the authTag
 * verification in `final()`).
 */
export function decrypt(blob: EncryptedBlob, keys: KeyProvider): Buffer {
  const key = keys.getKey(blob.keyId);
  assertKeyLength(key, blob.keyId);

  const iv = Buffer.from(blob.iv, "base64");
  const authTag = Buffer.from(blob.authTag, "base64");
  const ciphertext = Buffer.from(blob.ciphertext, "base64");

  if (iv.length !== IV_BYTES) {
    throw new Error(`crypto: IV inválido (esperado ${IV_BYTES} bytes, veio ${iv.length})`);
  }
  if (authTag.length !== AUTH_TAG_BYTES) {
    throw new Error(
      `crypto: authTag inválido (esperado ${AUTH_TAG_BYTES} bytes, veio ${authTag.length})`,
    );
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  // `final()` throws if the authTag doesn't match (wrong key or tampered data).
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function assertKeyLength(key: Buffer, keyId: string): void {
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `crypto: chave "${keyId}" tem ${key.length} bytes, esperado ${KEY_BYTES} (AES-256)`,
    );
  }
}
