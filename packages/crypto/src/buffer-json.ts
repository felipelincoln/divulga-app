// BufferJSON-like — serializes/deserializes objects containing Buffers,
// preserving them across the round trip, before encrypting the chip's auth-state.
//
// Baileys' auth-state is a `{creds, keys}` blob full of Buffers (Signal keys,
// identities). A raw `JSON.stringify` loses the Buffer type (it becomes
// `{"type":"Buffer","data":[...]}` or an index object), so we use a
// replacer/reviver that marks each Buffer as `{type:"Buffer",data:"<base64>"}` —
// compatible with Baileys' `BufferJSON` convention, but without depending on it.

/** Serialized marker of a Buffer. */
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

/** replacer: swaps Buffer/Uint8Array for `{type:"Buffer",data:"<base64>"}`. */
function replacer(this: Record<string, unknown>, key: string, _value: unknown): unknown {
  // We use `this[key]` (the raw value) instead of the already-processed `value`:
  // JSON.stringify calls `Buffer#toJSON()` BEFORE passing the value to the
  // replacer, which would destroy the Buffer. `this[key]` is still the original
  // Buffer.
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

/** reviver: swaps `{type:"Buffer",data:"<base64>"}` back for a Buffer. */
function reviver(_key: string, value: unknown): unknown {
  if (isBufferMarker(value)) {
    return Buffer.from(value.data, "base64");
  }
  return value;
}

/** Serializes an object (with Buffers) into a JSON string preserving the Buffers. */
export function serializeWithBuffers(value: unknown): string {
  return JSON.stringify(value, replacer);
}

/** Deserializes a string produced by `serializeWithBuffers`, restoring Buffers. */
export function deserializeWithBuffers<T = unknown>(json: string): T {
  return JSON.parse(json, reviver) as T;
}

/** The chip's auth-state as the transport delivers it: opaque `{creds, keys}` blob. */
export interface ChipAuthState {
  creds: unknown;
  keys: unknown;
}

/** Serializes the chip's auth-state into a Buffer ready for `encrypt`. */
export function serializeChipAuth(state: ChipAuthState): Buffer {
  return Buffer.from(serializeWithBuffers(state), "utf8");
}

/** Restores the chip's auth-state from the Buffer returned by `decrypt`. */
export function deserializeChipAuth(plaintext: Buffer): ChipAuthState {
  return deserializeWithBuffers<ChipAuthState>(plaintext.toString("utf8"));
}
