// Invite-links view types — the row shape the table renders + the state metadata.
// Mirrors features/numbers/data/types.ts (real API types, no mock).

export type InviteState = 'active' | 'disabled' | 'archived'

/** A row of trpc.invites.list — lean (no groupIds; the edit dialog fetches those). */
export type InviteRow = {
  id: string
  name: string
  state: InviteState
  publicUrl: string
  groupsCount: number
  clicksTotal: number
  sourceLabel: string | null
  landingMode: boolean
}

export const STATE_META: Record<InviteState, { label: string; dot: string }> = {
  active: { label: 'Ativo', dot: 'bg-emerald-500' },
  disabled: { label: 'Desabilitado', dot: 'bg-muted-foreground' },
  archived: { label: 'Arquivado', dot: 'bg-muted-foreground' },
}
