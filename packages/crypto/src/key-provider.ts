// KeyProvider — resolves `keyId` -> a 32-byte key, supporting rotation.
//
// The interface hides the key origin (env today, real KMS later). Decryption
// always uses the `keyId` stored in the blob; encryption uses the current key.
// Rotating = adding a new key and pointing current at it; old blobs still decrypt
// with the old key, which stays in the map.

import { KEY_BYTES } from "./envelope.js";

export interface KeyProvider {
  /** Resolves the raw key (32 bytes) for a `keyId`. Throws if unknown. */
  getKey(keyId: string): Buffer;
  /** The `keyId` targeted by new encryptions (the current rotation key). */
  currentKeyId(): string;
  /** All known `keyId`s (current + old ones still decryptable). */
  keyIds(): string[];
}

/** In-memory KeyProvider built from a `keyId -> Buffer(32)` map. */
export class StaticKeyProvider implements KeyProvider {
  private readonly keys: ReadonlyMap<string, Buffer>;
  private readonly current: string;

  constructor(keys: Map<string, Buffer>, currentKeyId: string) {
    if (keys.size === 0) {
      throw new Error("crypto: KeyProvider precisa de ao menos uma chave");
    }
    for (const [id, key] of keys) {
      if (key.length !== KEY_BYTES) {
        throw new Error(
          `crypto: chave "${id}" tem ${key.length} bytes, esperado ${KEY_BYTES} (AES-256)`,
        );
      }
    }
    if (!keys.has(currentKeyId)) {
      throw new Error(`crypto: currentKeyId "${currentKeyId}" não está no mapa de chaves`);
    }
    this.keys = keys;
    this.current = currentKeyId;
  }

  getKey(keyId: string): Buffer {
    const key = this.keys.get(keyId);
    if (key === undefined) {
      throw new Error(`crypto: keyId desconhecido "${keyId}" (chave rotacionada/ausente?)`);
    }
    return key;
  }

  currentKeyId(): string {
    return this.current;
  }

  keyIds(): string[] {
    return [...this.keys.keys()];
  }
}

/**
 * Builds a `StaticKeyProvider` from the environment.
 *
 * `KMS_KEYS` is a JSON `{"<keyId>": "<base64 of 32 bytes>", ...}`.
 * `KMS_CURRENT_KEY_ID` chooses the current key; if omitted and there's only one
 * key, it becomes the current one.
 *
 * E.g.: KMS_KEYS='{"k1":"<base64>","k2":"<base64>"}' KMS_CURRENT_KEY_ID=k2
 */
export function keyProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): StaticKeyProvider {
  const raw = env.KMS_KEYS;
  if (!raw || raw.trim() === "") {
    throw new Error("crypto: KMS_KEYS não definido no ambiente");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("crypto: KMS_KEYS não é JSON válido");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error('crypto: KMS_KEYS deve ser um objeto {"keyId":"base64",...}');
  }

  const keys = new Map<string, Buffer>();
  for (const [keyId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new Error(`crypto: valor de KMS_KEYS["${keyId}"] não é string base64`);
    }
    const key = Buffer.from(value, "base64");
    if (key.length !== KEY_BYTES) {
      throw new Error(
        `crypto: KMS_KEYS["${keyId}"] decodifica em ${key.length} bytes, esperado ${KEY_BYTES}`,
      );
    }
    keys.set(keyId, key);
  }

  const explicitCurrent = env.KMS_CURRENT_KEY_ID;
  let current: string;
  if (explicitCurrent && explicitCurrent.trim() !== "") {
    current = explicitCurrent.trim();
  } else if (keys.size === 1) {
    current = [...keys.keys()][0]!;
  } else {
    throw new Error(
      "crypto: KMS_CURRENT_KEY_ID é obrigatório quando KMS_KEYS tem mais de uma chave",
    );
  }

  return new StaticKeyProvider(keys, current);
}
