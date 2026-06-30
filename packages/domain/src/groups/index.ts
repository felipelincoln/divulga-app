// GROUPS module — the IMPURE group operations (DB writes) + the single WRITER of the
// `group`, `group_member`, and `member_event` tables. The PURE eligibility / freeze rules
// live in @divulga/contracts (groups.ts). Consumers wire the lifecycle service
// (makeGroupLifecycle), the cancelGroupJobs op, and the tx-threaded membership seams
// (record.ts + members.ts) instead of re-deriving group writes. The membership ENGINE
// (snapshot diff + salt/hashing) lives in apps/workers and composes these seams.
//
// NOTE: the chip↔group join (`chip_group`) is owned by the CHIPS module — a chip's
// participation in a group is a chip concern (see chips/participation.ts).

export * from "./jobs.js";
export * from "./service.js";
export * from "./record.js";
export * from "./members.js";
