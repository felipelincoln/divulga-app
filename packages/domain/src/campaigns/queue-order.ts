// CAMPAIGN QUEUE — pure reorder logic (no DB). The Fila tab lets the user move a
// queued round; the gate (queue.reserveNext) opens rounds by queue_rank, so a
// reorder just permutes the rank VALUES among the reorderable rounds. Pure +
// testable; the router does the DB (dedupe links→rounds, fetch ranks, lock, apply).

export interface QueueRound {
  /** The round (batch × product × cycle). ONE entry per distinct round. */
  roundKey: string;
  /** Current queue_rank (unique per round). */
  rank: bigint;
}

export interface RankUpdate {
  roundKey: string;
  rank: bigint;
}

/**
 * Moves `movedRoundKey` to immediately BEFORE `beforeRoundKey` (or to the END when
 * `beforeRoundKey` is null), then permutes the EXISTING rank values onto the new
 * order (the set of ranks is invariant → no collisions, no renumber). The OPEN
 * round (`currentRoundKey`) is PINNED by identity and never moves. Returns only the
 * rounds whose rank changed. Returns [] when the move is a no-op or invalid
 * (moving the pinned round, an unknown round, or before itself).
 *
 * Correctness relies on ranks being UNIQUE per round (guaranteed by the ingest
 * sequence). With unique ranks the slot permutation is a bijection.
 */
export function reorderRanks(
  rounds: readonly QueueRound[],
  currentRoundKey: string | null,
  movedRoundKey: string,
  beforeRoundKey: string | null,
): RankUpdate[] {
  const ordered = [...rounds].sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  // Pin the OPEN round by IDENTITY (not position) — it may not be the lowest rank.
  const reorderable = ordered.filter((x) => x.roundKey !== currentRoundKey);

  const moved = reorderable.find((x) => x.roundKey === movedRoundKey);
  if (!moved) return []; // pinned / unknown → not reorderable
  if (beforeRoundKey === movedRoundKey) return []; // before self → no-op

  const rest = reorderable.filter((x) => x.roundKey !== movedRoundKey);
  let insertAt = rest.length; // default: to the end
  if (beforeRoundKey != null) {
    const bi = rest.findIndex((x) => x.roundKey === beforeRoundKey);
    if (bi >= 0) insertAt = bi;
  }
  const newOrder = [...rest.slice(0, insertAt), moved, ...rest.slice(insertAt)];

  // Permute the existing rank values (sorted) onto the new order.
  const slots = reorderable.map((x) => x.rank).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const updates: RankUpdate[] = [];
  newOrder.forEach((x, i) => {
    const rank = slots[i]!;
    if (x.rank !== rank) updates.push({ roundKey: x.roundKey, rank });
  });
  return updates;
}
