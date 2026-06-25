// @divulga/crypto — PSEUDONYMIZATION of identifiers for metrics.
//
// Turns a person's identifier (WhatsApp LID/JID) into a deterministic and
// IRREVERSIBLE pseudonym, to deduplicate members (join/left/read) without
// persisting raw PII (LGPD). It's not a cipher (there's no "decrypt") — it's a
// keyed hash.

import { createHmac } from "node:crypto";

/**
 * HMAC-SHA256(salt, value) → 32 hex chars. The `salt` is SECRET and PER ACCOUNT:
 *  - secret ⇒ can't be brute-force reversed (the LID space is small);
 *  - per account ⇒ the SAME person isn't linkable across different accounts.
 * 128 bits (32 hex) suffice for COUNT(DISTINCT) without a practical collision.
 * Deterministic: the same (salt, value) always yields the same hash → dedup works.
 */
export function hashPseudonym(salt: string, value: string): string {
  return createHmac("sha256", salt).update(value, "utf8").digest("hex").slice(0, 32);
}
