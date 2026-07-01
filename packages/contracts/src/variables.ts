// VARIABLES — canonical PURE rules for the variable library (no DB, no I/O). A
// variable is a `name` ($name in templates) with multiple `values`; ONE value is drawn
// per send. The draw is DETERMINISTIC by a seed (e.g. the job_id) so a retry renders the
// same value, and the name enters the hash so distinct variables decorrelate. Pure hash
// (FNV-1a) — contracts is zero-I/O/portable, so no node:crypto.
//
// Wired at send time: the template exposes every account variable as $name and the send
// draws a value (resolveVariables → drawVariableValue). Mirrors contracts/{groups,coupons}.ts
// (pure rules in contracts; the domain module owns the table).

export interface VariableConfig {
  /** bare identifier — the template token is `$name`, e.g. name "cta" → $cta. */
  readonly name: string;
  readonly values: readonly string[];
}

const NAME_RE = /^[a-z][a-z0-9_]*$/;

/** Normalizes a user-entered name: trim, drop a leading `$`, lowercase. */
export function normalizeVariableName(raw: string): string {
  return raw.trim().replace(/^\$+/, "").toLowerCase();
}

/** Drops empty/whitespace-only values (trimmed). */
export function cleanVariableValues(values: readonly string[]): string[] {
  return values.map((v) => v.trim()).filter((v) => v.length > 0);
}

export function validateVariableConfig(c: {
  name: string;
  values: readonly string[];
}): { valid: true } | { valid: false; reason: string } {
  const name = normalizeVariableName(c.name);
  if (!NAME_RE.test(name))
    return { valid: false, reason: "nome deve ser [a-z][a-z0-9_]* (ex.: cta)" };
  if (cleanVariableValues(c.values).length === 0)
    return { valid: false, reason: "precisa de ao menos 1 valor" };
  return { valid: true };
}

/** FNV-1a → non-negative 32-bit int (pure, deterministic, portable). */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Draws ONE value DETERMINISTICALLY by `seed` (same seed ⇒ same value; the `name` enters
 * the hash so two variables don't always draw the same index in one send). Empty list →
 * "" (the draw never fails). The seed is the per-send key (job_id) at wiring time.
 */
export function drawVariableValue(
  name: string,
  values: readonly string[],
  seed: string,
): string {
  if (values.length === 0) return "";
  return values[hash32(`divulga:var:${name}:${seed}`) % values.length]!;
}

/**
 * Resolves a whole variable library for one send → name→value map (first wins on a
 * duplicate name; the per-account unique index guarantees uniqueness upstream).
 */
export function resolveVariables(
  vars: readonly VariableConfig[],
  seed: string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const v of vars) {
    if (map.has(v.name)) continue;
    map.set(v.name, drawVariableValue(v.name, v.values, seed));
  }
  return map;
}
