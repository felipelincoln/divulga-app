// Shared types + display meta for the Campanhas DataTable (mirrors
// features/invites/data/types.ts). The row is what `campaigns.list` returns:
// the raw campaign scalars plus a `_count` of the exit-group and coupon sets.

export type CampaignStatus = 'active' | 'paused' | 'archived'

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
  /** eligible coupons (campaign_coupon join) — for the badge overflow. */
  coupons?: { coupon: { id: string; name: string } }[]
  createdAt: string
  /** sizes of the exit-group + eligible-coupon sets (absent on optimistic rows). */
  _count?: { groups: number; coupons: number }
}

/** "a cada 30 min" / "a cada 45 seg" from the stored ms + display unit. */
function formatInterval(intervalMs: number, unit: 'seconds' | 'minutes'): string {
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
