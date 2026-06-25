// PRODUCERS — TZ-aware ROUND SCHEDULING (pure, no I/O).
//
// The cadence core: a campaign owns a `window` (HH:MM..HH:MM), an `intervalMs`
// (inter-round spacing) and `daysOfWeek`. Each inbound link = a "round" blasted
// to ALL the campaign's output groups; rounds are spaced by `intervalMs` and held
// inside the window/days. We PRE-STAMP the round's `available_at` at ingestion
// (anchored to window_open + R×interval, no drift), so the queue only has to
// promote `available_at <= now`.
//
// TZ CORRECTNESS — the window/days are evaluated in the ACCOUNT'S timezone, NOT
// UTC (fixes the previous `setUTCHours`/`getUTCDay` bug). We use `Intl.DateTimeFormat`
// (no new deps) to read the local time-of-day + weekday of any instant in `tz`,
// and to compute `tz`'s UTC offset at an instant so we can build "calendar day D
// at HH:MM local in tz" as a correct UTC `Date` across the offset (São Paulo is a
// fixed UTC−3 today, but this is written generally via the Intl offset).
//
// Assumes DAYTIME windows (start < end). Window end is EXCLUSIVE: a round at
// exactly `end` rolls to the next active day's `start`.

/** Active window — wall-clock HH:MM strings (matches CampaignSnapshot.policy.window). */
export interface ScheduleWindow {
  start: string; // "HH:MM"
  end: string; // "HH:MM"  (EXCLUSIVE)
}

/** Minutes-since-midnight of an "HH:MM" string. */
function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map((s) => Number(s));
  return (h ?? 0) * 60 + (m ?? 0);
}

interface LocalParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  weekday: number; // 0=Sunday .. 6=Saturday (JS getDay convention)
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Reads the LOCAL (tz) calendar parts + weekday of an instant. Uses
 * `Intl.DateTimeFormat` with the IANA `tz` — the only dependency-free way to get
 * TZ-correct wall-clock values.
 */
function localParts(instant: Date, tz: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = fmt.formatToParts(instant);
  const get = (t: string): string =>
    parts.find((p) => p.type === t)?.value ?? "";
  // `en-US` with hour12:false can emit "24" for midnight — normalize to 0.
  let hour = Number(get("hour"));
  if (hour === 24) hour = 0;
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour,
    minute: Number(get("minute")),
    second: Number(get("second")),
    weekday: WEEKDAY_INDEX[get("weekday")] ?? 0,
  };
}

/**
 * The UTC offset (in minutes) of `tz` AT the given instant — i.e. local - UTC.
 * For America/Sao_Paulo (UTC−3) this is −180. Computed by comparing the wall
 * clock that `tz` shows for `instant` against the same instant read as UTC.
 */
function tzOffsetMinutes(instant: Date, tz: string): number {
  const lp = localParts(instant, tz);
  // The local wall clock, interpreted AS IF it were UTC.
  const asUtc = Date.UTC(
    lp.year,
    lp.month - 1,
    lp.day,
    lp.hour,
    lp.minute,
    lp.second,
  );
  // Difference vs the real instant (rounded to the minute) = the offset.
  return Math.round((asUtc - instant.getTime()) / 60000);
}

/**
 * Constructs the UTC `Date` for "calendar day (y/m/d) at `minutesOfDay` local in
 * `tz`". Correct across the tz offset AND across DST transitions.
 *
 * `naiveUtc` is the wall clock read AS IF it were UTC. The real instant is
 * `naiveUtc - offset`, where `offset` is tz's UTC offset (local − UTC). But the
 * offset is itself a function of the instant: around a DST step, the offset at the
 * naive instant can differ from the offset at the corrected instant, which is an
 * off-by-one (one DST step, typically ±60min). So we iterate to a FIXPOINT:
 * subtract the offset, re-derive the offset AT that candidate, and if it changed,
 * correct once more with the new offset. One DST step needs ≤1 extra pass; we cap
 * at 2 iterations and stop on convergence. For fixed-offset zones (São Paulo) the
 * offset never changes, so this stays exact and costs no extra correction.
 *
 * Edge cases at the boundary:
 *  - SPRING-FORWARD gap (local 02:00–03:00 in New York on 2026-03-08 doesn't
 *    exist): the fixpoint maps the wall clock FORWARD past the gap (02:30 → 03:30),
 *    consistently.
 *  - FALL-BACK overlap (local 01:00–02:00 occurs twice): we pick the FIRST
 *    occurrence (the pre-transition offset) consistently.
 */
function localWallToUtc(
  year: number,
  month: number, // 1..12
  day: number,
  minutesOfDay: number,
  tz: string,
): Date {
  const h = Math.floor(minutesOfDay / 60);
  const m = minutesOfDay % 60;
  const naiveUtc = Date.UTC(year, month - 1, day, h, m, 0);
  // local = utc + offset  ⇒  utc = naiveUtc - offset.
  let offset = tzOffsetMinutes(new Date(naiveUtc), tz);
  let utc = naiveUtc - offset * 60000;
  // Fixpoint: re-derive the offset AT the candidate; if it differs from the offset
  // we applied (a DST step), re-correct with the new offset. ≤2 passes converge.
  for (let i = 0; i < 2; i++) {
    const offsetAtCandidate = tzOffsetMinutes(new Date(utc), tz);
    if (offsetAtCandidate === offset) break;
    offset = offsetAtCandidate;
    utc = naiveUtc - offset * 60000;
  }
  return new Date(utc);
}

/** Does this local weekday belong to the active set? Empty set = all days. */
function dayActive(weekday: number, daysOfWeek: number[]): boolean {
  return daysOfWeek.length === 0 || daysOfWeek.includes(weekday);
}

/**
 * The earliest instant ≥ `now` whose local (tz) time-of-day ∈ [start, end) AND
 * whose local weekday ∈ `daysOfWeek` (empty = all days).
 *  - inside an active window now  → `now` (unchanged);
 *  - active day, before `start`   → today's local `start`;
 *  - active day, at/after `end`   → the next active day's `start`;
 *  - inactive day                 → the next active day's `start`.
 */
export function firstWindowOpen(
  now: Date,
  window: ScheduleWindow,
  daysOfWeek: number[],
  tz: string,
): Date {
  const startMin = hhmmToMinutes(window.start);
  const endMin = hhmmToMinutes(window.end);

  // Walk forward up to 8 local days (covers any week_days subset).
  for (let d = 0; d <= 8; d++) {
    // The local calendar day `d` days after `now` — derive its y/m/d by reading
    // the parts of (now + d days). Adding 24h-steps in UTC then re-reading local
    // parts is robust for fixed-offset zones (SP).
    const probe = new Date(now.getTime() + d * 24 * 60 * 60 * 1000);
    const lp = localParts(probe, tz);
    if (!dayActive(lp.weekday, daysOfWeek)) continue;

    const dayStart = localWallToUtc(lp.year, lp.month, lp.day, startMin, tz);

    if (d === 0) {
      const nowMin = lp.hour * 60 + lp.minute + lp.second / 60;
      if (nowMin >= startMin && nowMin < endMin) {
        return now; // already inside the window today.
      }
      if (nowMin < startMin) {
        return dayStart; // before today's open.
      }
      // at/after today's end → fall through to later days.
      continue;
    }
    return dayStart; // first future active day → its local open.
  }
  // No active day within the lookahead (defensive — should not happen for a
  // non-empty/standard week set): hold ~a week out.
  return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
}

/**
 * Advances ONE round from `prev` (a previously-stamped round instant):
 *   candidate = prev + intervalMs;
 *   if candidate's local time-of-day < end AND its weekday ∈ daysOfWeek → candidate;
 *   else → the next active day's local `start`.
 *
 * `prev` is assumed to already be a valid in-window round instant (the cursor),
 * so we never need to check candidate ≥ start: stepping forward from an in-window
 * instant by a positive interval keeps us ≥ start until we cross `end`.
 */
export function advanceRound(
  prev: Date,
  intervalMs: number,
  window: ScheduleWindow,
  daysOfWeek: number[],
  tz: string,
): Date {
  const endMin = hhmmToMinutes(window.end);
  const candidate = new Date(prev.getTime() + intervalMs);
  const lp = localParts(candidate, tz);
  const candMin = lp.hour * 60 + lp.minute + lp.second / 60;

  if (candMin < endMin && dayActive(lp.weekday, daysOfWeek)) {
    return candidate;
  }
  // Overflowed the window (or landed on an inactive day) → roll to the next
  // active day's open. `firstWindowOpen` from the candidate finds it (candidate is
  // already past today's end, so it skips to a future day's start).
  return firstWindowOpen(candidate, window, daysOfWeek, tz);
}

/**
 * RE-STAMP a sequence of pending rounds with a NEW schedule (cadence edit:
 * window/interval/days changed). PURE — mirrors `reserveRound`'s cursor walk:
 *  - round 0 → firstWindowOpen(now);
 *  - round R → advanceRound from the previous round's instant.
 *
 * `roundCount` = how many rounds to re-stamp (one per distinct old `available_at`,
 * in arrival order). Returns the new `available_at` per round AND the next cursor
 * (the campaign's `next_round_at` continues from after the last round; null when
 * there were no rounds). The DB edge applies these to the jobs of each round and
 * sets sub_state = available_at > now ? 'awaiting_window' : 'eligible'.
 */
export function restampRounds(
  roundCount: number,
  now: Date,
  intervalMs: number,
  window: ScheduleWindow,
  daysOfWeek: number[],
  tz: string,
): { availableAt: Date[]; nextCursor: Date | null } {
  const availableAt: Date[] = [];
  let cursor: Date | null = null;
  for (let r = 0; r < roundCount; r++) {
    const at = cursor ?? firstWindowOpen(now, window, daysOfWeek, tz);
    availableAt.push(at);
    cursor = advanceRound(at, intervalMs, window, daysOfWeek, tz);
  }
  return { availableAt, nextCursor: cursor };
}
