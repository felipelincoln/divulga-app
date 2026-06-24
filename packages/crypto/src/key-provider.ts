// KeyProvider — resolve `keyId` -> chave de 32 bytes, suportando rotação.
//
// A interface esconde a origem das chaves (env hoje, KMS real depois). Decifrar
// sempre usa o `keyId` gravado no blob; cifrar usa a chave corrente. Rotacionar
// = adicionar uma nova chave e apontar a corrente pra ela; blobs antigos ainda
// decifram pela chave antiga, que continua no mapa.

import { KEY_BYTES } from "./envelope.js";

export interface KeyProvider {
  /** Resolve a chave bruta (32 bytes) de um `keyId`. Lança se desconhecido. */
  getKey(keyId: string): Buffer;
  /** `keyId` alvo de novas cifragens (a chave corrente da rotação). */
  currentKeyId(): string;
  /** Todos os `keyId` conhecidos (corrente + antigas ainda decifráveis). */
  keyIds(): string[];
}

/** KeyProvider em memória a partir de um mapa `keyId -> Buffer(32)`. */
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
 * Constrói um `StaticKeyProvider` a partir do ambiente.
 *
 * `KMS_KEYS` é um JSON `{"<keyId>": "<base64 de 32 bytes>", ...}`.
 * `KMS_CURRENT_KEY_ID` escolhe a chave corrente; se omitido e houver só uma
 * chave, ela vira a corrente.
 *
 * Ex.: KMS_KEYS='{"k1":"<base64>","k2":"<base64>"}' KMS_CURRENT_KEY_ID=k2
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
