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
// The SQL edge (campaigns.dispatches) joins CampaignLinkStatus × CampaignGroup
// LEFT JOIN reservation_cooldown (the job_id source of truth) LEFT JOIN job +
// dispatch, and feeds the row shape below into this pure classifier.

export type DispatchAction = "revert" | "force" | "none";

/** Row shape from the dispatches join needed to classify the action. */
export interface DispatchLogRow {
  /** the link's resolved canonical product (null = link didn't resolve). */
  canonicalProductId: string | null;
  /** the deterministic job_id for (product × group × cycle), or null if none. */
  jobId: string | null;
  /** the job's state (e.g. 'delivered'), or null when there is no job. */
  state: string | null;
  /** true if a Dispatch row exists for the job (a real sent message). */
  hasDispatch: boolean;
}

/**
 * Classifies the action for one (link × group) dispatch row. Pure.
 *  - delivered Job/Dispatch (real sent message) → 'revert';
 *  - resolved link but NO job for the group (cooldown-blocked) → 'force';
 *  - otherwise → 'none'.
 */
export function classifyDispatchAction(r: DispatchLogRow): DispatchAction {
  const delivered = r.jobId !== null && (r.hasDispatch || r.state === "delivered");
  if (delivered) return "revert";
  // resolved link (product known) but no reservation/job for this group → blocked.
  const blocked = r.canonicalProductId !== null && r.jobId === null;
  if (blocked) return "force";
  return "none";
}
