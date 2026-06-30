// Shared display types for the Números feature. (The screen is wired to the real
// tRPC `chips` API — the former mock fixtures are gone.)

/** Display status of the avatar dot (derived from a chip's sessionState). */
export type ChipStatus = 'connected' | 'disconnected'

/** A chip row from trpc.chips.list (returns all scalar fields). */
export type ChipRecord = {
  id: string
  label: string
  phone: string | null
  avatarUrl: string | null
  sessionState: string
  dailyLimit: number
  effectiveLimitToday: number
  jitterMinMs: number
  jitterMaxMs: number
}

/** A chip's daily send budget (from trpc.chips.health.perChip). */
export type Health = { id: string; balance: number; effectiveLimit: number }

/** Mirrors the Prisma ChipEventType enum (the Registros log). */
export type ChipEventType =
  | 'session_open'
  | 'session_qr'
  | 'session_reconnect'
  | 'session_drop'
  | 'session_logged_out'
  | 'session_parked'
  | 'membership_sync'
  | 'group_left'
  | 'send'
  | 'warmup_step'
  | 'limit_reached'
  | 'config_change'
  | 'enabled'
  | 'disabled'
