// CHIPS — canonical PURE rules for the chip lifecycle (no DB, no I/O). Small but the
// single source of truth for the two derivations the chip CRUD applies: the effective
// daily ceiling a new chip starts at, and the ramp state implied by the warmup toggle.
// Consumed by the chips domain store (ChipStore) — mirrors contracts/groups.ts (pure
// rules in contracts, the DB owner in @divulga/domain).

/** The ramp lifecycle of a chip's warmup (mirrors the Prisma RampState enum as strings). */
export type RampState = "warming" | "warmed";

/**
 * The effective send ceiling a chip starts the day at. A new (or reconfigured) chip's
 * effective_limit_today seeds from its configured daily_limit; the warmup ramp only ever
 * LOWERS it from there across the warmup window (ramp scheduler), never above it.
 */
export function seedEffectiveLimit(dailyLimit: number): number {
  return dailyLimit;
}

/** The ramp state implied by the warmup toggle: on → still warming, off → already warmed. */
export function warmupRampState(warmupOn: boolean): RampState {
  return warmupOn ? "warming" : "warmed";
}
