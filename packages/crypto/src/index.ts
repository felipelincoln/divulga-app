// @divulga/crypto — envelope encryption dos segredos (auth de chip + chaves Shopee).
//
// AES-256-GCM com `keyId` por blob (rotação transparente: o blob decifra pela
// chave que o cifrou). KeyProvider abstrai a origem das chaves (env hoje, KMS
// real depois). BufferJSON-like preserva os Buffers do auth-state do chip.
// Zero deps externas — só node:crypto.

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

export { hashPseudonimo } from "./hash.js";
