// @divulga/crypto — envelope encryption of secrets (chip auth + Shopee keys).
//
// AES-256-GCM with a per-blob `keyId` (transparent rotation: the blob decrypts
// with the key that encrypted it). KeyProvider abstracts the key origin (env
// today, real KMS later). BufferJSON-like preserves the Buffers in the chip's
// auth-state. Zero external deps — only node:crypto.

export const PACKAGE_NAME = "@divulga/crypto";

export {
  encrypt,
  decrypt,
  type EncryptedBlob,
  IV_BYTES,
  AUTH_TAG_BYTES,
  KEY_BYTES,
} from "./envelope.js";

export {
  type KeyProvider,
  StaticKeyProvider,
  keyProviderFromEnv,
} from "./key-provider.js";

export {
  serializeWithBuffers,
  deserializeWithBuffers,
  serializeChipAuth,
  deserializeChipAuth,
  type ChipAuthState,
} from "./buffer-json.js";

export { encryptChipAuth, decryptChipAuth } from "./chip-auth.js";

export { hashPseudonym } from "./hash.js";
