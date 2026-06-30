// PRODUCERS — DELIVERY ESTIMATE (pure, no I/O).
//
// Mirrors the GCRA gate's cadence to project WHEN the next N rounds will fire. It
// is an APPROXIMATION: the real gate also depends on the live queue + INV.A state
// (in-flight per group, chip coverage), which this pure fn cannot see. It answers
// "if the campaign drains uninterrupted from `nextAllowedAt`, when does round k
// open?" — the value the UI shows as "previsto/aproximado".
//
// Model (one round per interval, held inside the window/days, account tz):
//   t = max(now, nextAllowedAt ?? now)
//   for k in 0..n-1:
//     t = clampIntoWindow(t)   // roll forward to the next valid window open if needed
//     record t                 // round k opens here
//     t = t + intervalMs       // the gate advances the TAT by one interval
//   (the final t after the loop is NOT recorded)
//
// clampIntoWindow(t): if t's wall-time in [start,end) AND its weekday is active → t;
// otherwise → the next window open at/after t (reuse firstWindowOpen, which also
// handles the day flip).

import {
  firstWindowOpen,
  hhmmToMinutes,
  localParts,
  localWallToUtc,
  dayActive,
  type ScheduleWindow,
} from "./schedule.js";

/**
 * Projects the opening instants of the next `n` rounds. Returns `null` when the
 * schedule is unreachable (invalid window / empty week_days / interval longer than
 * the window) so the caller never surfaces firstWindowOpen's +7d fallback as a
 * real estimate.
 *
 * @param n            number of rounds to project (≥0; 0 → []).
 * @param now          the evaluation instant.
 * @param nextAllowedAt the campaign's GCRA TAT (next_allowed_at; null = no send yet).
 * @param window       wall-clock {start,end} (HH:MM) in `tz`.
 * @param weekDays     active weekdays (0=Sun..6=Sat; empty = all days).
 * @param intervalMs   inter-round spacing.
 * @param tz           account IANA timezone.
 */
export function estimateDelivery(
  n: number,
  now: Date,
  nextAllowedAt: Date | null,
  window: ScheduleWindow | null,
  weekDays: number[],
  intervalMs: number,
  tz: string,
): Date[] | null {
  if (n <= 0) return [];
  if (intervalMs <= 0) return null;

  // NULL window = 24/7 (the queue runs anytime). Rounds at max(now, nextAllowedAt) +
  // k×interval, rolling past inactive weekdays (to the next active day's 00:00 local).
  if (window === null) {
    let t = new Date(Math.max(now.getTime(), (nextAllowedAt ?? now).getTime()));
    const out: Date[] = [];
    for (let k = 0; k < n; k++) {
      if (weekDays.length > 0) {
        let guard = 0;
        while (!dayActive(localParts(t, tz).weekday, weekDays)) {
          if (guard++ >= 8) return null; // no active day in the lookahead.
          // Roll to the NEXT local calendar day's 00:00. Anchor through today's
          // local midnight first so the +36h probe always lands on the following
          // calendar date regardless of t's time-of-day, then re-anchor to that
          // date's 00:00 via localWallToUtc — DST-correct (its fixpoint) and with
          // seconds zeroed (minutesOfDay=0), unlike a fixed-24h ms add.
          const lp = localParts(t, tz);
          const todayMidnight = localWallToUtc(lp.year, lp.month, lp.day, 0, tz);
          const next = localParts(
            new Date(todayMidnight.getTime() + 36 * 60 * 60_000),
            tz,
          );
          t = localWallToUtc(next.year, next.month, next.day, 0, tz);
        }
      }
      out.push(t);
      if (k < n - 1) t = new Date(t.getTime() + intervalMs);
    }
    return out;
  }

  // VALIDATE the schedule (reachability). OVERNIGHT (start > end) is not projected
  // here (the windowed math assumes daytime) → returns null = "no estimate shown".
  // The runtime GATE still honors overnight; this is only the UI projection.
  const startMin = hhmmToMinutes(window.start);
  const endMin = hhmmToMinutes(window.end);
  if (!(startMin < endMin)) return null; // empty / inverted window.
  if (intervalMs <= 0) return null; // a non-positive interval never advances.
  const windowLenMs = (endMin - startMin) * 60_000;
  if (intervalMs > windowLenMs) return null; // a round can't follow inside the window.
  // weekDays empty = all days (reachable). A non-empty set with no valid day in 0..6
  // can't happen (values are 0..6); but guard a set whose every value is out of range.
  if (weekDays.length > 0 && !weekDays.some((d) => d >= 0 && d <= 6)) return null;

  /**
   * Clamp `t` into a valid window open: if t is inside the window on an active day,
   * return t; otherwise the next window open at/after t. firstWindowOpen does both
   * (it returns t unchanged when already inside; else rolls to the next active
   * day's open, handling the day flip).
   */
  const clampIntoWindow = (t: Date): Date => firstWindowOpen(t, window, weekDays, tz);

  // Sanity-check the clamp actually lands inside a valid window (defends against the
  // +7d fallback when no active day exists in the lookahead).
  const landsInWindow = (t: Date): boolean => {
    const lp = localParts(t, tz);
    const min = lp.hour * 60 + lp.minute + lp.second / 60;
    return min >= startMin && min < endMin && dayActive(lp.weekday, weekDays);
  };

  let t = new Date(Math.max(now.getTime(), (nextAllowedAt ?? now).getTime()));
  const out: Date[] = [];
  for (let k = 0; k < n; k++) {
    t = clampIntoWindow(t);
    if (!landsInWindow(t)) return null; // unreachable (no active day) → explicit null.
    out.push(t);
    if (k < n - 1) t = new Date(t.getTime() + intervalMs);
  }
  return out;
}
