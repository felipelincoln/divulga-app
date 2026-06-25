// CADENCE — per-chip spacing floor + jitter, no busy-wait. DESIGN §6.
//
// The cadence floor is the CENTRAL anti-ban: it spreads the day's volume across
// the account's active window. The ChipRunner loop WAITS (await sleep) until the
// next allowed send — never busy-waits, never pulls early.
//
//   floor_ms = ceil( active_window_hours * 3600 / effective_day_limit ) * 1000
//
// - effective_day_limit = daily_balance.effective_limit (NOT the remaining
//   balance — a partial balance does not compress the spacing). During warmup
//   it's the ramp limit.
// - jitter (chip.jitterMinMs/MaxMs) is added AROUND the floor (anti-fingerprint),
//   it does not replace the floor.
//
// In-memory runner state (next_send_allowed_at). Crash-safety: after a restart
// the chip resumes respecting the floor from the next send (worst case it sends
// a bit early — acceptable, the floor still spreads the volume).

import type { ChipId } from "@divulga/queue";

export interface CadenceConfig {
  /** Hours of the chips' active window in the day (basis of the floor). 24 = whole day. */
  activeWindowHours: number;
  /** Effective day limit (daily_balance.effective_limit). */
  effectiveDayLimit: number;
  /** Minimum jitter added around the floor (ms). */
  jitterMinMs: number;
  /** Maximum jitter added around the floor (ms). */
  jitterMaxMs: number;
}

/** Injectable random generator (deterministic tests). */
export type Rng = () => number;

function randInt(min: number, max: number, rng: Rng): number {
  if (max <= min) return min;
  // clamp: rng() is [0,1); the Math.min guards the edge case rng()===1.
  return Math.min(max, min + Math.floor(rng() * (max - min + 1)));
}

/**
 * Cadence floor (ms) for an effective limit within a window. Limit 0 → floor =
 * the whole window (no sends; the balance gate handles the full chip before then).
 */
export function floorMs(cfg: { activeWindowHours: number; effectiveDayLimit: number }): number {
  const windowSec = cfg.activeWindowHours * 3600;
  if (cfg.effectiveDayLimit <= 0) return Math.ceil(windowSec) * 1000;
  return Math.ceil(windowSec / cfg.effectiveDayLimit) * 1000;
}

/**
 * Per-chip cadence state (in-memory in the runner). `next[chip]` is the epoch-ms
 * from which the chip may send again.
 */
export class Cadence {
  private readonly next = new Map<string, number>();
  private readonly configs = new Map<string, CadenceConfig>();
  private readonly rng: Rng;

  constructor(rng: Rng = Math.random) {
    this.rng = rng;
  }

  /** Recomputes when the limit changes (ramp step, daily reset). */
  configure(chipId: ChipId, cfg: CadenceConfig): void {
    this.configs.set(chipId, cfg);
  }

  floorMs(chipId: ChipId): number {
    const cfg = this.configs.get(chipId);
    if (!cfg) return 0;
    return floorMs(cfg);
  }

  /**
   * After a send: schedules the next = now + randomized INTERVAL (jitter).
   *
   * The interval between sends is the RATE anti-ban (+ anti-fingerprint). We no
   * longer add the "window/limit floor": spreading the day's volume across the
   * whole window (e.g. 200/day over 24h ≈ 7min/msg) is too slow for real use (a
   * deals broadcast goes out in bursts). Daily VOLUME stays capped by the BALANCE
   * GATE (effective_limit), not by the spacing. Rate safety is tuned by the
   * `chip.jitterMin/MaxMs` interval (e.g. 10–30s in production).
   */
  registerSend(chipId: ChipId, now: Date): void {
    const cfg = this.configs.get(chipId);
    const interval = cfg ? randInt(cfg.jitterMinMs, cfg.jitterMaxMs, this.rng) : 0;
    this.next.set(chipId, now.getTime() + interval);
  }

  /** Epoch-ms of the next allowed send (0 = may send now). */
  nextSendAllowedAt(chipId: ChipId): number {
    return this.next.get(chipId) ?? 0;
  }

  /** How much remains (ms) until the next send; <=0 = already allowed. */
  waitMs(chipId: ChipId, now: Date): number {
    return this.nextSendAllowedAt(chipId) - now.getTime();
  }
}
