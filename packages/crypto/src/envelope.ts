// Envelope encryption AES-256-GCM (só node:crypto, zero deps externas).
//
// O segredo (auth de chip, chaves Shopee) é cifrado em repouso. Cada blob
// carrega o `keyId` da chave que o cifrou — assim a rotação de chave decifra
// um blob antigo pela chave guardada no próprio blob, sem perder o secret.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { KeyProvider } from "./key-provider.js";

/** Tamanho do IV (nonce) do GCM em bytes. 96 bits é o recomendado p/ AES-GCM. */
export const IV_BYTES = 12;
/** Tamanho do authTag do GCM em bytes (128 bits). */
export const AUTH_TAG_BYTES = 16;
/** Tamanho da chave AES-256 em bytes. */
export const KEY_BYTES = 32;

const ALGORITHM = "aes-256-gcm";

/**
 * Blob cifrado pronto p/ persistir. Todos os campos binários ficam em base64
 * pra trafegar/gravar como texto (coluna `text`/`jsonb` no Postgres).
 */
export interface EncryptedBlob {
  /** Texto cifrado, base64. */
  ciphertext: string;
  /** Nonce do GCM, base64. */
  iv: string;
  /** Tag de autenticação do GCM, base64. */
  authTag: string;
  /** Id da chave que cifrou este blob (p/ rotação). */
  keyId: string;
}

/**
 * Cifra `plaintext` com AES-256-GCM. Se `keyId` for omitido, usa a chave
 * corrente do provider (a alvo de novas escritas). O `keyId` resolvido é
 * guardado no blob pra decifrar depois mesmo após rotação.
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
 * Decifra um `EncryptedBlob`. Resolve a chave pelo `keyId` gravado no blob
 * (rotação transparente). Lança se a chave for desconhecida, se a chave for
 * a errada, ou se o ciphertext/iv/tag tiverem sido adulterados (o GCM falha
 * a verificação do authTag em `final()`).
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
  // `final()` lança se o authTag não bate (chave errada ou dado adulterado).
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function assertKeyLength(key: Buffer, keyId: string): void {
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `crypto: chave "${keyId}" tem ${key.length} bytes, esperado ${KEY_BYTES} (AES-256)`,
    );
  }
}
