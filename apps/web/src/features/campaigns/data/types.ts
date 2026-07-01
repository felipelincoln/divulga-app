// Shared types + display meta for the Campanhas DataTable (mirrors
// features/invites/data/types.ts). The row is what `campaigns.list` returns:
// the raw campaign scalars plus a `_count` of the exit-group and coupon sets.

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'archived'

export interface CampaignRow {
  id: string
  name: string
  status: CampaignStatus | string
  /** account-tz window; null = 24/7. */
  window: { start: string; end: string } | null
  /** ISO weekday numbers (0=Sun…6=Sat); empty = all days. */
  daysOfWeek: number[]
  /** inter-send spacing, canonical in ms. */
  intervalMs: number
  /** the user's chosen display unit for the interval. */
  intervalUnit: 'seconds' | 'minutes'
  /** the single entry group (@g.us) the campaign listens to; null = none yet. */
  entryGroupJid: string | null
  /** the resolved entry group (id + subject) for its avatar; null = none set. */
  entryGroup?: { id: string; subject: string } | null
  /** exit groups (campaign_group join) — for the stacked avatars. */
  groups?: { group: { id: string; subject: string } }[]
  /** eligible coupons (campaign_coupon_v2 join) — for the badge overflow. */
  couponV2s?: { couponV2: { id: string; name: string } }[]
  createdAt: string
  /** sizes of the exit-group + eligible-coupon sets (absent on optimistic rows). */
  _count?: { groups: number; couponV2s: number }
}

/** Production-status badge meta (label + status dot). */
export const STATUS_META: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativa', dot: 'bg-green-500' },
  paused: { label: 'Pausada', dot: 'bg-amber-500' },
  draft: { label: 'Rascunho', dot: 'bg-muted-foreground' },
  archived: { label: 'Arquivada', dot: 'bg-muted-foreground' },
}

const WEEKDAY_ABBR = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']

/** "a cada 30 min" / "a cada 45 seg" from the stored ms + display unit. */
export function formatInterval(intervalMs: number, unit: 'seconds' | 'minutes'): string {
  if (unit === 'seconds') return `a cada ${Math.round(intervalMs / 1000)} seg`
  return `a cada ${Math.round(intervalMs / 60_000)} min`
}

/** One-line cadence for the card: "A cada 10 min das 08:00 às 23:00" (or just the
 *  interval when there's no window / 24/7). */
export function formatCadence(
  intervalMs: number,
  unit: 'seconds' | 'minutes',
  window: { start: string; end: string } | null
): string {
  const base = formatInterval(intervalMs, unit)
  const cap = base.charAt(0).toUpperCase() + base.slice(1)
  return window ? `${cap} das ${window.start} às ${window.end}` : cap
}

/** "24/7" when no window; else "08:00–22:00" with the days suffix when restricted.
 *  An empty OR all-7 day set means "every day" — no redundant suffix. */
export function formatWindow(
  window: { start: string; end: string } | null,
  daysOfWeek: number[]
): string {
  const everyDay = daysOfWeek.length === 0 || daysOfWeek.length === 7
  if (!window) {
    return everyDay ? '24/7' : `Todo dia · ${formatDays(daysOfWeek)}`
  }
  const span = `${window.start}–${window.end}`
  return everyDay ? span : `${span} · ${formatDays(daysOfWeek)}`
}

/** "Seg–Sex" when contiguous, else "Seg, Qua, Sex". Empty = "todos". */
function formatDays(days: number[]): string {
  if (days.length === 0) return 'todos'
  const sorted = [...days].sort((a, b) => a - b)
  const contiguous = sorted.every((d, i) => i === 0 || d === sorted[i - 1]! + 1)
  if (contiguous && sorted.length > 2) {
    return `${WEEKDAY_ABBR[sorted[0]!]}–${WEEKDAY_ABBR[sorted[sorted.length - 1]!]}`
  }
  return sorted.map((d) => WEEKDAY_ABBR[d]).join(', ')
}
