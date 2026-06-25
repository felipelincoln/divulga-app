// WARMUP RAMP — pure curve of the effective limit during warmup.
//
// A freshly-paired chip doesn't fire the full limit right away (anti-ban): it ramps
// in steps over ~7 days up to the `targetLimit` (= chip.dailyLimit). The scheduling/
// persistence LOGIC lives in the worker's scheduler (startWarmupRamp); here only the
// curve MATH — pure and testable, no I/O.

/** Warmup days until reaching the target limit. */
export const RAMP_DAYS = 7;

/**
 * Effective limit on day `daysElapsed` of the ramp (0 = first day).
 *
 * Linear curve in daily steps: day 0 already starts from a fraction of the target
 * (1/RAMP_DAYS, never 0 — a warming chip still sends something) and grows to the
 * target on day RAMP_DAYS. From there on (and for negative inputs, defensively) it
 * returns the full target.
 *
 *   day 0 → ceil(target*1/7), day 1 → ceil(target*2/7), … , day ≥7 → target.
 *
 * Always ≥1 (with target>0) and never above the target.
 */
export function warmupCurve(daysElapsed: number, targetLimit: number): number {
  if (targetLimit <= 0) return 0;
  if (daysElapsed >= RAMP_DAYS) return targetLimit;
  const day = Math.max(0, Math.floor(daysElapsed));
  const fraction = (day + 1) / RAMP_DAYS; // day 0 → 1/7, … , day 6 → 7/7.
  const limit = Math.ceil(targetLimit * fraction);
  return Math.min(targetLimit, Math.max(1, limit));
}

/**
 * WHOLE days elapsed between `start` and `now` in the account timezone. Uses the
 * civil dates (not the ms delta) so the rollover counts per calendar-day in the
 * timezone — aligned with `saldo_diario.dia`. Negative (clock rolled back) → 0.
 */
export function daysElapsed(start: Date, now: Date, tz: string): number {
  const ymd = (d: Date): string =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  const a = Date.parse(`${ymd(start)}T00:00:00.000Z`);
  const b = Date.parse(`${ymd(now)}T00:00:00.000Z`);
  const days = Math.floor((b - a) / 86_400_000);
  return Math.max(0, days);
}
