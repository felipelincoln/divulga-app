// @divulga/domain — business rules: campaign + chips over queue/transport,
// 2 send routes (campaign / quick blast), per-chip cadence floor.
// Stub: the real use cases arrive in the domain phase.

export const PACKAGE_NAME = "@divulga/domain";

// CHIPS module — consumption / atomic dispatch / cadence / reaper / attribution / session.
export * from "./chips/index.js";

// GROUPS module — IMPURE group ops: the canonical enable/disable lifecycle service
// (makeGroupLifecycle) + cancelGroupJobs. The PURE eligibility/freeze rules live in
// @divulga/contracts (groups.ts) — this is the single home for the DB-writing ops.
export * from "./groups/index.js";

// ASSEMBLY module — hermetic/deterministic render of the post (template + coupon +
// variables + preview) → Post from @divulga/contracts.
export * from "./assembly/index.js";

// PRODUCERS module — the producer→queue bridge: campaign (pipeline+reaction), quick
// blast, ingestion. WRITE-ONLY (resolve/reserve/assemble/persist). The job is born
// pending + claimable — no outbox/relay; the GCRA gate (queue) owns cadence.
export * from "./producers/index.js";

// INVENTORY module — the single owner of product_inventory (per-account product
// catalog). WRITE (captureInventoryItem, from the producer resolve) + READ
// (listInventory/getInventoryItem, for the API + future preview/message rendering) +
// backfill. Thumb composed via @divulga/shopee, persisted to object storage.
export * from "./inventory/index.js";

// CAMPAIGNS module — the single owner of campaign + campaign_group + campaign_coupon_v2
// (record lifecycle + read). The tRPC router is a thin caller; producers read through it.
export * from "./campaigns/index.js";

// BLAST module — the single owner of blast + blast_group (record lifecycle + read).
// The tRPC router is a thin caller; the quick-blast fan-out engine (producers/blast.ts)
// routes its blast/blast_group writes through the seams here.
export * from "./blast/index.js";

// COUPONS module — the single owner of coupon_v2 (the NEW per-account coupon library):
// CRUD + soft-delete; pure rules (apply math + pickBestCoupon) in @divulga/contracts.
// FOUNDATION — not wired to template/campaign/assembly yet (connected in the template
// redesign); coexists with the legacy `coupon` until then.
export * from "./coupons/index.js";

// VARIABLES module — the single owner of variable_v2 (the NEW per-account variable
// library: $name → one of N values, deterministic draw per send). CRUD + soft-delete;
// pure rules (validate + drawVariableValue) in @divulga/contracts. FOUNDATION — not wired
// to template/assembly yet; coexists with the legacy variable/variable_value until then.
export * from "./variables/index.js";

// CONTROLS module — Force (ignores cooldown, forcado_seq) + Revert (cancel by
// batch_id + revoke + revoke-on-confirm), idempotent.
export * from "./controls/index.js";

// METRICS module — read-only aggregations labeled by reliability (firm click,
// lagging commission by conversionId, floor receipt) + funnel + capture.
export * from "./metrics/index.js";

// ROUTER module — invite: unlimited links (subset of groups), best-group with
// optimistic reservation + invite_cache.
export * from "./router/index.js";

// NOTIFICATIONS module — in-app: 12 types, coalescence by dedup_key, auto-resolution
// by opposite state, list/unread + NotificacoesPort port + hook for the SSE edge.
export * from "./notifications/index.js";

// (redirect lives in the subpath export @divulga/domain/redirect — used by apps/redirector)
