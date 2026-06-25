// CONTROLS — per-dispatch LOG action classification (pure, no I/O).
//
// The campaign's per-dispatch log shows one row per (link × expected output
// group). Each row offers ONE action the UI can act on:
//
//   'revert' — a delivered Job/Dispatch exists for that (link, group): a real
//              sent message is out there → it can be revoked.
//   'force'  — the (link, group) was COOLDOWN-BLOCKED: the link RESOLVED (its
//              canonical product is known) but NO reservation/job was created for
//              that group (the `reservation_cooldown` INSERT returned 0; scenario
//              B — the link row still exists with its rawLink) → it can be forced.
//   'none'   — anything else (pending / in-flight / unresolved): nothing to undo
//              yet, nothing was blocked.
//
// The edge (campaigns.dispatches) expands each link's STORED `targetGroups`
// (captured at ingestion) into (link × group) pairs, recomputes the deterministic
// campaignJobId per pair, LEFT JOINs job + dispatch on it, and feeds the row shape
// below into this pure classifier. `jobExists` is the answer to "did a job get
// minted for this (link, group)?" — false = the group was cooldown-blocked.

export type DispatchAction = "revert" | "force" | "none";

/** Row shape (one per link × stored group) needed to classify the action. */
export interface DispatchLogRow {
  /** the link's resolved canonical product (null = link didn't resolve). */
  canonicalProductId: string | null;
  /** true if a job row exists for this (link, group) — false = cooldown-blocked. */
  jobExists: boolean;
  /** the job's state (e.g. 'delivered'), or null when there is no job. */
  state: string | null;
  /** true if a Dispatch row exists for the job (a real sent message). */
  hasDispatch: boolean;
}

/**
 * Classifies the action for one (link × group) dispatch row. Pure.
 *  - a job exists AND it's a real sent message (delivered OR has a Dispatch) → 'revert';
 *  - resolved link (product known) but NO job for the group (cooldown-blocked) → 'force';
 *  - otherwise (job pending/in-flight, or unresolved link) → 'none'.
 */
export function classifyDispatchAction(r: DispatchLogRow): DispatchAction {
  const delivered = r.jobExists && (r.hasDispatch || r.state === "delivered");
  if (delivered) return "revert";
  // resolved link (product known) but no job for this group → cooldown-blocked.
  const blocked = r.canonicalProductId !== null && !r.jobExists;
  if (blocked) return "force";
  return "none";
}
