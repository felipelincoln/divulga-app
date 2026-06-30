// GROUPS module — the IMPURE group operations (DB writes). The PURE eligibility /
// freeze rules live in @divulga/contracts (groups.ts). Consumers wire the lifecycle
// service (makeGroupLifecycle) and the cancelGroupJobs op instead of re-deriving
// group logic.

export * from "./jobs.js";
export * from "./service.js";
export * from "./participation.js";
