import { describe, expect, it } from "vitest";
import { reorderRanks, type QueueRound } from "./queue-order.js";

const R = (roundKey: string, rank: number): QueueRound => ({ roundKey, rank: BigInt(rank) });
// current order by rank: A(10) B(20) C(30) D(40)
const base = () => [R("A", 10), R("B", 20), R("C", 30), R("D", 40)];

// Apply the returned updates to a copy and return the resulting order (by rank).
function applied(rounds: QueueRound[], updates: { roundKey: string; rank: bigint }[]) {
  const byKey = new Map(rounds.map((r) => [r.roundKey, r.rank]));
  for (const u of updates) byKey.set(u.roundKey, u.rank);
  return [...byKey.entries()]
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k]) => k);
}

describe("reorderRanks", () => {
  it("move-to-front (before the first reorderable) — no pin", () => {
    const rounds = base();
    // move D before A → [D, A, B, C]
    const u = reorderRanks(rounds, null, "D", "A");
    expect(applied(rounds, u)).toEqual(["D", "A", "B", "C"]);
  });

  it("move-to-middle", () => {
    const rounds = base();
    // move A before C → [B, A, C, D]
    const u = reorderRanks(rounds, null, "A", "C");
    expect(applied(rounds, u)).toEqual(["B", "A", "C", "D"]);
  });

  it("move-to-end (beforeId null)", () => {
    const rounds = base();
    // move B to end → [A, C, D, B]
    const u = reorderRanks(rounds, null, "B", null);
    expect(applied(rounds, u)).toEqual(["A", "C", "D", "B"]);
  });

  it("PINS the OPEN round by identity, even when it isn't the lowest rank", () => {
    // C is the OPEN round but sits at rank 30 (not the head). It must never move.
    const rounds = base();
    const u = reorderRanks(rounds, "C", "D", "A"); // move D before A among {A,B,D}
    // C keeps rank 30; reorderable {A,B,D} permute {10,20,40} → [D,A,B] = 10,20,40
    const order = applied(rounds, u);
    // C stays where its rank 30 places it (after 10,20; before 40).
    expect(order).toEqual(["D", "A", "C", "B"]);
    // C's rank is untouched.
    expect(u.find((x) => x.roundKey === "C")).toBeUndefined();
  });

  it("refuses to move the pinned OPEN round → no updates", () => {
    expect(reorderRanks(base(), "A", "A", "C")).toEqual([]);
  });

  it("move-before-self → no-op", () => {
    expect(reorderRanks(base(), null, "B", "B")).toEqual([]);
  });

  it("unknown moved round → no-op", () => {
    expect(reorderRanks(base(), null, "Z", "A")).toEqual([]);
  });

  it("the rank multiset is INVARIANT after any move", () => {
    const rounds = base();
    const u = reorderRanks(rounds, null, "D", "B");
    const finalRanks = new Map(rounds.map((r) => [r.roundKey, r.rank]));
    for (const x of u) finalRanks.set(x.roundKey, x.rank);
    expect([...finalRanks.values()].sort((a, b) => (a < b ? -1 : 1))).toEqual([
      10n, 20n, 30n, 40n,
    ]);
  });
});
