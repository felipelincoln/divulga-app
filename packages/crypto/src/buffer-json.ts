// BufferJSON-like — serializa/desserializa objetos que contêm Buffers
// preservando-os pela ida e volta, antes de cifrar o auth-state do chip.
//
// O auth-state do Baileys é um blob `{creds, keys}` cheio de Buffers (chaves
// Signal, identidades). `JSON.stringify` cru perde o tipo Buffer (vira
// `{"type":"Buffer","data":[...]}` ou um objeto de índices), então usamos um
// replacer/reviver que marca cada Buffer como `{type:"Buffer",data:"<base64>"}`
// — compatível com a convenção `BufferJSON` do Baileys, mas sem depender dele.

/** Marcador serializado de um Buffer. */
interface BufferMarker {
  type: "Buffer";
  data: string; // base64
}

function isBufferMarker(value: unknown): value is BufferMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "Buffer" &&
    typeof (value as { data?: unknown }).data === "string"
  );
}

/** replacer: troca Buffer/Uint8Array por `{type:"Buffer",data:"<base64>"}`. */
function replacer(this: Record<string, unknown>, key: string, _value: unknown): unknown {
  // Usamos `this[key]` (valor cru) em vez do `value` já processado: o
  // JSON.stringify chama `Buffer#toJSON()` ANTES de passar o valor ao replacer,
  // o que destruiria o Buffer. `this[key]` ainda é o Buffer original.
  const original = this[key];
  if (Buffer.isBuffer(original)) {
    return { type: "Buffer", data: original.toString("base64") } satisfies BufferMarker;
  }
  if (original instanceof Uint8Array) {
    return {
      type: "Buffer",
      data: Buffer.from(original).toString("base64"),
    } satisfies BufferMarker;
  }
  return _value;
}

/** reviver: troca `{type:"Buffer",data:"<base64>"}` de volta por um Buffer. */
function reviver(_key: string, value: unknown): unknown {
  if (isBufferMarker(value)) {
    return Buffer.from(value.data, "base64");
  }
  return value;
}

/** Serializa um objeto (com Buffers) em string JSON preservando os Buffers. */
export function serializeWithBuffers(value: unknown): string {
  return JSON.stringify(value, replacer);
}

/** Desserializa uma string produzida por `serializeWithBuffers`, restaurando Buffers. */
export function deserializeWithBuffers<T = unknown>(json: string): T {
  return JSON.parse(json, reviver) as T;
}

/** Auth-state do chip como o transporte o entrega: blob opaco `{creds, keys}`. */
export interface ChipAuthState {
  creds: unknown;
  keys: unknown;
}

/** Serializa o auth-state do chip em um Buffer pronto p/ `encrypt`. */
export function serializeChipAuth(state: ChipAuthState): Buffer {
  return Buffer.from(serializeWithBuffers(state), "utf8");
}

/** Restaura o auth-state do chip a partir do Buffer devolvido por `decrypt`. */
export function deserializeChipAuth(plaintext: Buffer): ChipAuthState {
  return deserializeWithBuffers<ChipAuthState>(plaintext.toString("utf8"));
}
