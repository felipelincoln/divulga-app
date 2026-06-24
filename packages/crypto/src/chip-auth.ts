// Atalhos de alto nível: cifrar/decifrar o auth-state do chip em um passo.
// Junta a serialização BufferJSON-like com o envelope AES-256-GCM.

import { decrypt, encrypt, type EncryptedBlob } from "./envelope.js";
import type { KeyProvider } from "./key-provider.js";
import {
  deserializeChipAuth,
  serializeChipAuth,
  type ChipAuthState,
} from "./buffer-json.js";

/**
 * Serializa `{creds, keys}` preservando Buffers e cifra em um `EncryptedBlob`.
 * É o que o `saveAuth` do transporte persiste no banco.
 */
export function encryptChipAuth(
  state: ChipAuthState,
  keys: KeyProvider,
  keyId?: string,
): EncryptedBlob {
  return encrypt(serializeChipAuth(state), keys, keyId);
}

/**
 * Decifra e restaura `{creds, keys}` (com Buffers). É o que o `loadAuth` do
 * transporte usa pra reabrir a sessão.
 */
export function decryptChipAuth(blob: EncryptedBlob, keys: KeyProvider): ChipAuthState {
  return deserializeChipAuth(decrypt(blob, keys));
}
