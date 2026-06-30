// @divulga/contracts — the SINGLE SOURCE of contracts.
//
// Everything depends on this package: producers (campaign, quick blast), queue,
// chips and transport import from here. Pure TS + Zod, ZERO I/O.
//
// Map of the modules:
//  - ids        : branded identity keys (id_pedido, conta_id, grupo_id, ...)
//  - enums      : shared statuses (terminal state, per-group status, ...)
//  - post       : the rendered post (the job's opaque payload)
//  - source     : discriminated union {campanha | disparo_rapido}
//  - policy     : rate_key + blast policy (window/interval)
//  - job        : the JOB ENVELOPE (the contract that owns the architecture) + outbox
//  - feedback   : terminal feedback chip↔queue, queue→producer, dispatch, cancel
//  - transport  : the Transport interface (raw hooks) + the hooks' payloads
//  - groups     : the canonical GROUP rules (eligibility / inert / freeze) — the
//                 SINGLE source of truth so no module re-derives group logic
//  - coupons    : the canonical COUPON rules (apply math, applicability, pickBestCoupon)
//                 for the new coupon library — FOUNDATION, not wired yet
//  - variables  : the canonical VARIABLE rules (validate + deterministic value draw)
//                 for the new variable library — FOUNDATION, not wired yet

export const PACKAGE_NAME = "@divulga/contracts";

export * from "./ids.js";
export * from "./enums.js";
export * from "./post.js";
export * from "./source.js";
export * from "./policy.js";
export * from "./job.js";
export * from "./feedback.js";
export * from "./transport.js";
export * from "./groups.js";
export * from "./coupons.js";
export * from "./variables.js";
export * from "./chips.js";
export * from "./invites.js";
