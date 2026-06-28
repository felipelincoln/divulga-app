// INVENTORY storage — the SINGLE memoized object-storage handle for the module (thumb
// upload on write, public URL on read). Env-driven; `null` when S3_* is unset (the
// catalog still records rows, just without a persisted thumb). The MinIO client does
// NOT connect on construct, so memoizing one handle is cheap. This is the ONE place the
// module touches storage — no consumer wires storageFromEnv() on its own.

import { storageFromEnv, type ObjectStorage } from "@divulga/storage";

let _storage: ObjectStorage | null | undefined;

export function inventoryStorage(): ObjectStorage | null {
  if (_storage === undefined) _storage = storageFromEnv();
  return _storage;
}

/** Resolver that turns a stored thumb key into a public URL (null when unset/off). */
export function thumbUrlResolver(): (ref: string | null) => string | null {
  const s = inventoryStorage();
  return (ref) => (ref && s ? s.publicUrl(ref) : null);
}
