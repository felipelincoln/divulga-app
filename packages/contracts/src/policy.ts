// rate_key and BLAST POLICY — what the queue uses to order and release.
//
// Source: arquitetura.md §Contratos-chave, fila-de-envios.md §"Gating de
// horário e cadência", 01-data-model.md §3/§7.

import { z } from "zod";

// ───────────────────────────────────────────────────────────────────────────
// rate_key — the pacing key the queue uses to space releases, GLOBAL per key
// (across lanes and concurrent consumers). THE PRODUCER DEFINES IT:
//   - campaign:    rate_key = the group (spaces blasts per group by the interval)
//   - quick blast: its own DISJOINT key, interval 0 (born available)
// It's an opaque string to the queue; it only serves as a release-serialization key.
// ───────────────────────────────────────────────────────────────────────────
export const rateKeySchema = z.string().min(1).brand<"RateKey">();
export type RateKey = z.infer<typeof rateKeySchema>;

// ───────────────────────────────────────────────────────────────────────────
// Active window — hours/day in which the job may be released (HH:MM, account
// timezone). Outside the window the queue HOLDS (never discards).
// ───────────────────────────────────────────────────────────────────────────
const hourMinute = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "esperado HH:MM (24h)");

export const windowSchema = z.object({
  start: hourMinute,
  end: hourMinute,
});
export type Window = z.infer<typeof windowSchema>;

// ───────────────────────────────────────────────────────────────────────────
// Blast policy (window + days + interval) — OPTIONAL on the job.
// Absent = free passage: window always open, no interval wait in the queue; the
// fine cadence becomes the chip's SAFETY FLOOR (never zero). Cooldown only on the
// campaign. (arquitetura.md §Contratos-chave "política de disparo?")
//   week_days:    0=Sunday .. 6=Saturday
//   interval_sec: spacing between releases of the same rate_key (campaign)
// ───────────────────────────────────────────────────────────────────────────
export const blastPolicySchema = z.object({
  window: windowSchema,
  week_days: z.array(z.number().int().min(0).max(6)),
  interval_sec: z.number().int().nonnegative(),
});
export type BlastPolicy = z.infer<typeof blastPolicySchema>;
