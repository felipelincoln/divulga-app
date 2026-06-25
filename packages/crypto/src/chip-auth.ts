// High-level shortcuts: encrypt/decrypt the chip's auth-state in one step.
// Joins the BufferJSON-like serialization with the AES-256-GCM envelope.

import { decrypt, encrypt, type EncryptedBlob } from "./envelope.js";
import type { KeyProvider } from "./key-provider.js";
import {
  deserializeChipAuth,
  serializeChipAuth,
  type ChipAuthState,
} from "./buffer-json.js";

/**
 * Serializes `{creds, keys}` preserving Buffers and encrypts into an `EncryptedBlob`.
 * It's what the transport's `saveAuth` persists in the database.
 */
export function encryptChipAuth(
  state: ChipAuthState,
  keys: KeyProvider,
  keyId?: string,
): EncryptedBlob {
  return encrypt(serializeChipAuth(state), keys, keyId);
}

/**
 * Decrypts and restores `{creds, keys}` (with Buffers). It's what the transport's
 * `loadAuth` uses to reopen the session.
 */
export function decryptChipAuth(blob: EncryptedBlob, keys: KeyProvider): ChipAuthState {
  return deserializeChipAuth(decrypt(blob, keys));
}
