// deriveMessageId — deterministic messageId = f(job_id). DESIGN §3.
//
// The wire messageId (WAMessageKey.id) is DERIVED from the job_id in a stable way:
// a retry of the SAME job reuses the SAME messageId → WhatsApp dedups it in the
// group (closes bug-door #2: a crash between send and ack does not duplicate the message).
//
// ASSUMPTION (until validated in e2e): the length/charset that Baileys accepts in
// sendMessage(jid, content, { messageId }) and that survives the server's dedup is
// NOT validated. We use SHA-256(job_id) → first 16 bytes → UPPERCASE HEX
// (32 chars), a stable and safe format. If Baileys requires a specific format
// (e.g. `3EB0...` style), adjust the encoder while KEEPING the determinism.

import { createHash } from "node:crypto";

import type { MessageId } from "@divulga/contracts";
// The id flavor that the queue objects carry (see the note in @divulga/queue).
import type { JobId } from "@divulga/queue";

/** Namespacing to avoid collisions with other uses of the job_id hash. */
const NAMESPACE = "divulga:msgid:";

/**
 * Deterministic messageId, stable across resends of the same job.
 * SHA-256(`divulga:msgid:<job_id>`) → 16 bytes → uppercase hex (32 chars).
 */
export function deriveMessageId(jobId: JobId): MessageId {
  const h = createHash("sha256").update(`${NAMESPACE}${jobId}`).digest("hex");
  return h.slice(0, 32).toUpperCase() as MessageId;
}
