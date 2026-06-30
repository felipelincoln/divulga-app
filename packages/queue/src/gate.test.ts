// FATIA 7 — the per-campaign GCRA gate, PURE model (no DB, no mocks, no docker).
//
// The REAL gate is SQL: queue.ts `reserveNext` PASSO 1 (the `UPDATE campaign ...`
// statement, lines ~280-304). It is validated LIVE by de-risk against Postgres.
// For CI we cannot run that SQL, so this file extracts the gate's DECISION LOGIC
// into a pure `gateAllows(...)` that MIRRORS the SQL one-to-one, and pins it.
//
// MAPPING — each SQL predicate ↔ a gateAllows branch (keep in lock-step with the
// SQL if reserveNext changes):
//
//   SQL                                                          gateAllows
//   ─────────────────────────────────────────────────────────   ──────────────────
//   c.status = 'active'                                          status === 'active'
//   (now AT TIME ZONE tz)::time >= window->>'start'             now wall-time >= start
//   (now AT TIME ZONE tz)::time <  window->>'end'               now wall-time <  end   (EXCLUSIVE)
//   cardinality(week_days)=0 OR dow = ANY(week_days)            dayActive(weekday, weekDays)
//   now >= COALESCE(next_allowed_at, '-infinity')              now >= (tat ?? -inf)
//   NOT EXISTS pending+unlocked of current_round_key  (GUARD)   currentRoundHandedOut === true
//   EXISTS pending+unlocked of a DISTINCT round_key IN the      hasCoveredNewRound === true
//     chip's covered groups w/ no in-flight on that group (S2)
//   next_allowed_at = GREATEST(now, COALESCE(tat,now)) + iv     newTat = max(now, tat ?? now) + iv
//
// PASSO 2 (the claim) is a separate, post-gate step. Its window re-check (S3) — no
// NEW claim after the window closes — is modeled by `passo2Claims(now, end, tz)`
// below, exercised independently of gateAllows (PASSO 1 opens a round; PASSO 2 may
// still refuse to hand out a job once the window has closed).
//
// The window/weekday wall-clock evaluation mirrors the SQL's
// `(now AT TIME ZONE tz)::time` — the wall clock in the account tz. We read it with
// Intl.DateTimeFormat here (the same dependency-free technique @divulga/domain's
// schedule.ts uses) rather than importing the domain helpers: the queue package does
// NOT depend on @divulga/domain (and must not — domain depends on queue, so the
// reverse would cycle). Keeping the tz reader local makes this test self-contained
// and pure (no DB, no cross-package coupling).

import { describe, expect, it } from "vitest";

// ── Local tz helpers (mirror schedule.ts semantics; kept self-contained). ──────

/** Minutes-since-midnight of an "HH:MM" string. */
function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map((s) => Number(s));
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Local (tz) wall-clock minutes-of-day + weekday (0=Sun..6=Sat) of an instant. */
function localWall(instant: Date, tz: string): { minutes: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = fmt.formatToParts(instant);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  let hour = Number(get("hour"));
  if (hour === 24) hour = 0;
  const WEEKDAY: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  return {
    minutes: hour * 60 + Number(get("minute")) + Number(get("second")) / 60,
    weekday: WEEKDAY[get("weekday")] ?? 0,
  };
}

/** Does this weekday belong to the active set? Empty set = all days (SQL: len 0). */
function dayActive(weekday: number, weekDays: number[]): boolean {
  return weekDays.length === 0 || weekDays.includes(weekday);
}

// ── Pure model of reserveNext PASSO 1 (mirrors the SQL; see header). ───────────

interface GateInput {
  now: Date;
  /** Campaign GCRA TAT = next_allowed_at (null = no send yet). */
  tat: Date | null;
  windowStart: string; // "HH:MM"
  windowEnd: string; // "HH:MM" (EXCLUSIVE)
  weekDays: number[]; // 0=Sun..6=Sat; empty = all days
  intervalMs: number;
  status: "active" | "paused" | "stopped" | string;
  /** GUARD: is the current round fully handed out (no pending+unlocked job of it)? */
  currentRoundHandedOut: boolean;
  /**
   * S2 COVERAGE-AWARE: is there a pending + UNLOCKED job of a DISTINCT round_key
   * IN this chip's covered groups, with NO in-flight on that group? The SQL
   * round-pick subquery AND the EXISTS-new-round guard both carry this predicate,
   * so the gate only OPENS (advances the TAT for) a round this chip can contribute
   * to. A round whose groups the chip doesn't cover → false → denied (no TAT burn).
   */
  hasCoveredNewRound: boolean;
  tz: string;
}

interface GateDecision {
  allowed: boolean;
  /** The advanced TAT when allowed; null when denied (no TAT move). */
  newTat: Date | null;
}

/**
 * Pure mirror of reserveNext PASSO 1. Returns whether the gate OPENS a new round
 * and, if so, the re-anchored next_allowed_at. When denied, newTat is null (the SQL
 * UPDATE matches 0 rows → no TAT change).
 *
 * Branch order is irrelevant (the SQL is a conjunction of WHERE predicates); we just
 * AND them. The wall-time window check uses localParts(now, tz) === the SQL's
 * `(now AT TIME ZONE tz)::time`.
 */
function gateAllows(i: GateInput): GateDecision {
  const DENIED: GateDecision = { allowed: false, newTat: null };

  // c.status = 'active'
  if (i.status !== "active") return DENIED;

  // window: (now tz)::time in [start, end)  (end EXCLUSIVE) + weekday in week_days.
  const lp = localWall(i.now, i.tz);
  const startMin = hhmmToMinutes(i.windowStart);
  const endMin = hhmmToMinutes(i.windowEnd);
  if (!(lp.minutes >= startMin && lp.minutes < endMin)) return DENIED;
  if (!dayActive(lp.weekday, i.weekDays)) return DENIED;

  // now >= COALESCE(tat, -infinity)
  if (i.tat !== null && i.now.getTime() < i.tat.getTime()) return DENIED;

  // GUARD: current round fully handed out (don't orphan a round's other groups).
  if (!i.currentRoundHandedOut) return DENIED;

  // S2: EXISTS a newer round this chip CAN OPEN AND contribute to (covered group,
  // no in-flight on that group). A round outside the chip's coverage → no TAT burn.
  if (!i.hasCoveredNewRound) return DENIED;

  // ALLOWED — re-anchor: GREATEST(now, COALESCE(tat, now)) + interval.
  const anchor = Math.max(i.now.getTime(), (i.tat ?? i.now).getTime());
  return { allowed: true, newTat: new Date(anchor + i.intervalMs) };
}

/**
 * Pure mirror of reserveNext PASSO 2's window re-check (S3). PASSO 2 claims a job of
 * the already-open current round, but its `cand` CTE re-checks the window:
 *   (now AT TIME ZONE tz)::time < (window->>'end')::time
 * So once the window closes, PASSO 2 hands out NO new job even though PASSO 1 opened
 * the round in-window — the round's backlog resumes next window. (The other PASSO 2
 * predicates — round_key match, coverage, INV.A, SKIP LOCKED — are exercised by the
 * live DB de-risk; here we pin only the window gate, the part S3 added.)
 */
function passo2ClaimsInWindow(now: Date, windowEnd: string, tz: string): boolean {
  return localWall(now, tz).minutes < hhmmToMinutes(windowEnd);
}

// ── Fixtures. ──────────────────────────────────────────────────────────────────

const TZ = "America/Sao_Paulo"; // clean UTC−3
const sp = (iso: string): Date => new Date(`${iso}:00-03:00`);
const MIN = 60_000;

// A fully-OPEN baseline (every predicate satisfied) — each test flips ONE field to
// isolate the denial it asserts. now = Thu 2026-06-25 10:00 SP, inside 08:00–18:00.
const OPEN: GateInput = {
  now: sp("2026-06-25T10:00"),
  tat: null, // first send
  windowStart: "08:00",
  windowEnd: "18:00",
  weekDays: [0, 1, 2, 3, 4, 5, 6],
  intervalMs: 5 * MIN,
  status: "active",
  currentRoundHandedOut: true,
  hasCoveredNewRound: true,
  tz: TZ,
};

describe("gateAllows — denials (mirrors reserveNext PASSO 1 WHERE predicates)", () => {
  it("denied OUTSIDE the window (before start)", () => {
    const d = gateAllows({ ...OPEN, now: sp("2026-06-25T07:00") }); // before 08:00
    expect(d.allowed).toBe(false);
    expect(d.newTat).toBeNull();
  });

  it("denied OUTSIDE the window (at/after end — EXCLUSIVE)", () => {
    expect(gateAllows({ ...OPEN, now: sp("2026-06-25T18:00") }).allowed).toBe(false); // == end
    expect(gateAllows({ ...OPEN, now: sp("2026-06-25T19:30") }).allowed).toBe(false);
  });

  it("denied on an INACTIVE weekday", () => {
    // now is Thursday (4). Active set excludes Thu → denied.
    const d = gateAllows({ ...OPEN, weekDays: [0, 1, 2, 3, 5, 6] });
    expect(d.allowed).toBe(false);
  });

  it("denied when status !== 'active'", () => {
    expect(gateAllows({ ...OPEN, status: "paused" }).allowed).toBe(false);
    expect(gateAllows({ ...OPEN, status: "stopped" }).allowed).toBe(false);
  });

  it("denied when now < tat (the GCRA TAT not yet reached)", () => {
    const d = gateAllows({ ...OPEN, tat: sp("2026-06-25T10:05") }); // 5min in the future
    expect(d.allowed).toBe(false);
    expect(d.newTat).toBeNull();
  });

  it("denied when the current round is NOT fully handed out (the GUARD)", () => {
    const d = gateAllows({ ...OPEN, currentRoundHandedOut: false });
    expect(d.allowed).toBe(false);
  });

  it("denied when there is NO new round_key to open", () => {
    const d = gateAllows({ ...OPEN, hasCoveredNewRound: false });
    expect(d.allowed).toBe(false);
  });

  // S2 — coverage-aware open. A newer round EXISTS but its only pending job is in a
  // group this chip does NOT cover (or that group already has an in-flight job): the
  // SQL round-pick subquery + EXISTS-new-round guard filter it out → no covered new
  // round → gate denied → the TAT is NOT burned. (The campaign row-lock serializes
  // concurrent opens, so only a chip that can contribute advances the gate.)
  it("S2 — denied when the only newer round is OUTSIDE the chip's coverage (no TAT burn)", () => {
    const d = gateAllows({ ...OPEN, hasCoveredNewRound: false });
    expect(d.allowed).toBe(false);
    expect(d.newTat).toBeNull(); // TAT untouched — the round's coverage belongs to another chip.
  });

  it("S2 — allowed when the newer round HAS a job in a covered, in-flight-free group", () => {
    const d = gateAllows({ ...OPEN, hasCoveredNewRound: true });
    expect(d.allowed).toBe(true);
    expect(d.newTat).not.toBeNull();
  });
});

// ── S3 — PASSO 2 re-checks the window: no NEW claim after the window closes. ─────
describe("passo2ClaimsInWindow — PASSO 2 window re-check (S3)", () => {
  it("claims INSIDE the window", () => {
    expect(passo2ClaimsInWindow(sp("2026-06-25T17:59"), "18:00", TZ)).toBe(true);
  });

  it("does NOT claim AT/after the window end (EXCLUSIVE) — backlog resumes next window", () => {
    expect(passo2ClaimsInWindow(sp("2026-06-25T18:00"), "18:00", TZ)).toBe(false); // == end
    expect(passo2ClaimsInWindow(sp("2026-06-25T18:30"), "18:00", TZ)).toBe(false);
  });

  it("a round opened in-window by PASSO 1 stops draining once the window closes", () => {
    // PASSO 1 opened the round at 17:59 (in-window). As wall-time crosses 18:00,
    // PASSO 2 hands out nothing more — the whole round does NOT bleed post-close.
    const end = "18:00";
    expect(gateAllows({ ...OPEN, now: sp("2026-06-25T17:59") }).allowed).toBe(true); // PASSO 1 opens.
    expect(passo2ClaimsInWindow(sp("2026-06-25T17:59"), end, TZ)).toBe(true); // drains in-window.
    expect(passo2ClaimsInWindow(sp("2026-06-25T18:01"), end, TZ)).toBe(false); // no new claim post-close.
  });
});

describe("gateAllows — ALLOWED re-anchoring of next_allowed_at", () => {
  it("1st send (tat null) → newTat = now + interval", () => {
    const d = gateAllows({ ...OPEN, tat: null });
    expect(d.allowed).toBe(true);
    expect(d.newTat!.toISOString()).toBe(sp("2026-06-25T10:05").toISOString());
  });

  it("steady state (tat == now) → newTat = now + interval", () => {
    const now = sp("2026-06-25T10:00");
    const d = gateAllows({ ...OPEN, now, tat: now });
    expect(d.newTat!.toISOString()).toBe(sp("2026-06-25T10:05").toISOString());
  });

  it("re-anchors at GREATEST(now, tat): a (slightly) future-but-reached tat uses tat", () => {
    // tat == now exactly is the reached boundary; GREATEST(now, tat) = that instant.
    const now = sp("2026-06-25T10:00");
    const tat = sp("2026-06-25T10:00");
    const d = gateAllows({ ...OPEN, now, tat });
    expect(d.newTat!.toISOString()).toBe(sp("2026-06-25T10:05").toISOString());
  });

  it("CATCH-UP after a long gap re-anchors at NOW (not a burst of stale slots)", () => {
    // tat is 3 HOURS stale; the gate must move the TAT to now+interval, NOT
    // tat+interval (which would let a burst of back-dated slots fire).
    const now = sp("2026-06-25T10:00");
    const staleTat = sp("2026-06-25T07:00"); // 3h ago (also was before-window, now in)
    const d = gateAllows({ ...OPEN, now, tat: staleTat });
    expect(d.allowed).toBe(true);
    // GREATEST(now=10:00, tat=07:00) = 10:00 → newTat = 10:05.
    expect(d.newTat!.toISOString()).toBe(sp("2026-06-25T10:05").toISOString());
    // explicit negative: NOT tat+interval (07:05).
    expect(d.newTat!.toISOString()).not.toBe(sp("2026-06-25T07:05").toISOString());
  });
});

// ── ROUND-GROUPING: a round opens the gate ONCE; its N group-jobs drain without
// re-advancing the TAT; the NEXT round waits one interval. Modeled via gateAllows +
// a tiny in-flight-state simulation (no DB). This mirrors how PASSO 1 (gate) and
// PASSO 2 (claim, which does NOT touch the TAT) compose in reserveNext: PASSO 1 only
// fires when the current round is fully handed out AND a newer round exists.

describe("round-grouping — one TAT advance per round, N group-jobs drain free", () => {
  it("a 3-group round opens the gate ONCE; the next round waits one interval", () => {
    const interval = 5 * MIN;
    const base: GateInput = { ...OPEN, intervalMs: interval, tat: null };

    // In-flight model: each round_key has 3 group-jobs to hand out. The gate opens a
    // round only when the current one is fully handed out. We simulate two rounds
    // (R1 then R2) and track every gate decision + TAT.
    //
    // State: pendingInCurrentRound counts un-handed-out jobs of current_round_key.
    //        hasCoveredNewRound is true while a not-yet-opened round_key still has
    //        jobs the chip covers (this sim's chip covers all of them).
    let tat: Date | null = base.tat;
    let pendingInCurrentRound = 0; // before the first round opens, nothing is current
    const roundsRemaining = [3, 3]; // R1, R2 each have 3 group-jobs
    let nextUnopenedIdx = 0;

    let opens = 0;
    const tatHistory: string[] = [];

    // A "tick" = one reserveNext attempt. We advance simulated time by 1min per tick
    // so that, after a round's interval elapses, the next gate can fire.
    let t = sp("2026-06-25T10:00").getTime();
    const TICK = 1 * MIN;

    for (let tick = 0; tick < 30; tick++) {
      const now = new Date(t);

      // PASSO 1 (gate): fires only when current round fully handed out AND a covered
      // new round exists. currentRoundHandedOut = (pendingInCurrentRound === 0).
      const hasCoveredNewRound = nextUnopenedIdx < roundsRemaining.length;
      const decision = gateAllows({
        ...base,
        now,
        tat,
        currentRoundHandedOut: pendingInCurrentRound === 0,
        hasCoveredNewRound,
      });

      if (decision.allowed) {
        // Open the next round: TAT advances ONCE here.
        tat = decision.newTat;
        tatHistory.push(decision.newTat!.toISOString());
        opens += 1;
        pendingInCurrentRound = roundsRemaining[nextUnopenedIdx];
        nextUnopenedIdx += 1;
      }

      // PASSO 2 (claim): drains ONE group-job of the current round if any remain.
      // This does NOT touch the TAT (the key assertion of round-grouping).
      if (pendingInCurrentRound > 0) {
        pendingInCurrentRound -= 1;
      }

      t += TICK;
    }

    // The gate opened EXACTLY twice (once per round), not 6 times (once per group-job).
    expect(opens).toBe(2);

    // Each open advanced the TAT by exactly one interval, and R2 opened one interval
    // after R1 (the next round waits an interval).
    expect(tatHistory).toHaveLength(2);
    const r1 = new Date(tatHistory[0]).getTime();
    const r2 = new Date(tatHistory[1]).getTime();
    // R1 opened at now=10:00 → TAT 10:05. R2 can't open until now >= 10:05, and
    // re-anchors to GREATEST(now, 10:05) + interval. With 1min ticks, now reaches
    // 10:05 exactly → R2 TAT = 10:10.
    expect(tatHistory[0]).toBe(sp("2026-06-25T10:05").toISOString());
    expect(tatHistory[1]).toBe(sp("2026-06-25T10:10").toISOString());
    expect(r2 - r1).toBe(5 * MIN); // the next round waited exactly one interval.
  });

  it("while a round still has un-handed-out group-jobs the gate stays SHUT (TAT frozen)", () => {
    // current round NOT fully handed out → every gate attempt is denied, TAT never moves.
    const interval = 5 * MIN;
    let tat: Date | null = sp("2026-06-25T10:00");
    let denials = 0;
    for (let k = 0; k < 5; k++) {
      const d = gateAllows({
        ...OPEN,
        intervalMs: interval,
        now: new Date(tat!.getTime() + k * MIN), // time marches on
        tat,
        currentRoundHandedOut: false, // round still draining
        hasCoveredNewRound: true,
      });
      expect(d.allowed).toBe(false);
      expect(d.newTat).toBeNull();
      denials += 1;
    }
    expect(denials).toBe(5);
    // TAT untouched across the whole drain.
    expect(tat!.toISOString()).toBe(sp("2026-06-25T10:00").toISOString());
  });
});

// ── WINDOW PREDICATE (NULL = 24/7 / daytime / OVERNIGHT) — mirrors the new SQL CASE ──
// PASSO 1 + PASSO 2 gate the window with: NULL → always open; start < end → daytime
// [start,end); start > end → OVERNIGHT (>= start OR < end). End is EXCLUSIVE.
function windowOpen(
  now: Date,
  window: { start: string; end: string } | null,
  tz: string,
): boolean {
  if (window === null) return true;
  const t = localWall(now, tz).minutes;
  const s = hhmmToMinutes(window.start);
  const e = hhmmToMinutes(window.end);
  return s < e ? t >= s && t < e : t >= s || t < e;
}

describe("window predicate — null (24/7) / daytime / overnight", () => {
  const utc = "UTC";
  const at = (hhmm: string) => new Date(`2026-06-25T${hhmm}:00Z`); // wall-time in UTC

  it("NULL window = 24/7 (always open)", () => {
    expect(windowOpen(at("03:00"), null, utc)).toBe(true);
    expect(windowOpen(at("23:59"), null, utc)).toBe(true);
  });

  it("daytime [08:00,18:00): open inside, closed at end (exclusive) + before start", () => {
    const w = { start: "08:00", end: "18:00" };
    expect(windowOpen(at("08:00"), w, utc)).toBe(true);
    expect(windowOpen(at("17:59"), w, utc)).toBe(true);
    expect(windowOpen(at("18:00"), w, utc)).toBe(false);
    expect(windowOpen(at("07:59"), w, utc)).toBe(false);
  });

  it("overnight [22:00,02:00): open before + after midnight, closed midday", () => {
    const w = { start: "22:00", end: "02:00" };
    expect(windowOpen(at("22:00"), w, utc)).toBe(true);
    expect(windowOpen(at("23:30"), w, utc)).toBe(true);
    expect(windowOpen(at("01:59"), w, utc)).toBe(true);
    expect(windowOpen(at("02:00"), w, utc)).toBe(false);
    expect(windowOpen(at("12:00"), w, utc)).toBe(false);
    expect(windowOpen(at("21:59"), w, utc)).toBe(false);
  });
});
