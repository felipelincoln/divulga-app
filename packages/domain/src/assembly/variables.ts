// ASSEMBLY §3 — variable library + DETERMINISTIC DRAW. §Variáveis.
//
// Each $slug has N values; ONE is drawn per post. The draw is a function of the
// job_id (same job_id ⇒ same value — stable across retries; different ids ⇒
// distributes). Empty list → resolves EMPTY (the draw never fails).
//
// Determinism: hash(`divulga:variavel:<slug>:<job_id>`) → index mod N.
// The slug enters the hash so that two distinct slugs don't always draw the same
// index (decorrelates the variables from each other within the same job).

import { createHash } from "node:crypto";

import type { VariableLib } from "./types.js";

const NAMESPACE = "divulga:variavel:";

/** Hash → non-negative 32-bit integer (stable, deterministic). */
function hash32(s: string): number {
  const h = createHash("sha256").update(s).digest();
  // first 4 bytes, big-endian, unsigned.
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}

/** Draws 1 value of the variable deterministically per job_id. */
export function drawValue(
  slug: string,
  values: readonly string[],
  jobId: string,
): string {
  if (values.length === 0) return ""; // empty list → empty, never fails
  const idx = hash32(`${NAMESPACE}${slug}:${jobId}`) % values.length;
  return values[idx]!;
}

/**
 * Resolves the WHOLE variable library for this job → slug→value map.
 * Duplicate slugs: the first wins (the layer above guarantees per-account
 * uniqueness, but we defend against repeated input).
 */
export function resolveVariables(
  variables: readonly VariableLib[],
  jobId: string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const v of variables) {
    if (map.has(v.slug)) continue;
    map.set(v.slug, drawValue(v.slug, v.values, jobId));
  }
  return map;
}
