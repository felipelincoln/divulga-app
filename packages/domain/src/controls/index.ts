// @divulga/domain — CONTROLS module. controles.md.
//
// The user's MANUAL ACTIONS over what is already underway, each acting on the
// right layer through the CONTRACT (never reaching inside another layer):
//
//  §1 FORCE   — blasts a link that would be barred by the campaign's
//     cooldown/dedup. An explicit, audited override, per (product × group). The
//     id_pedido carries a force discriminator (forcado_seq = hash(idempotency_key))
//     ⇒ a new id, distinct from the job in cooldown. Blocked if there is a
//     non-terminal original in flight. Idempotent by idempotency_key (a unique
//     acao_forcar). Campaign only.
//
//  §2 REVERT  — undoes an entire batch by batch_id: Fila.cancelar for what didn't
//     go out (tombstone) + Transport.revoke for what was already sent +
//     revoke-on-confirm for what's in flight. Idempotent by batch_id (a unique
//     lote_reverter). The report separates out_of_window from non_actionable.

export { force } from "./force.js";
export type { ForceDeps, ForceInput, ForceResult } from "./force.js";

export { deriveForcedSeq, forcedJobId } from "./ids.js";

export { revert, revertJob, revokeOnConfirm } from "./revert.js";
export type {
  RevertDeps,
  RevertResult,
  ReportItem,
  RevertOutcome,
} from "./revert.js";

export { classifyDispatchAction } from "./dispatch-log.js";
export type { DispatchAction, DispatchLogRow } from "./dispatch-log.js";
