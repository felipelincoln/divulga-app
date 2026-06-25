// Raw-link hash — stable cache key for resolution_cache.
//
// The raw link pasted into the entry group becomes the per-account cache key. We
// hash it to (a) avoid storing the repeated raw URL and (b) have a fixed-size key.

import { createHash } from "node:crypto";

/** SHA-256 hex of the raw link (normalized: trim). resolution_cache key. */
export function hashRawLink(rawLink: string): string {
  return createHash("sha256").update(rawLink.trim(), "utf8").digest("hex");
}
