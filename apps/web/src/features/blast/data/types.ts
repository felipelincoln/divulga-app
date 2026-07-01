// Disparo rápido — row + status metadata shared by the Atividade table and atoms.

export type BlastRow = {
  blastId: string
  message: string
  /** BlastStatus: sending | completed | partial | failed. */
  state: string
  totalGroups: number
  createdAt: string | Date
}

// aggregated blast state → PT-BR label + status-dot color (mirrors campaigns).
export const STATUS_META: Record<string, { label: string; dot: string }> = {
  sending: { label: 'Enviando', dot: 'bg-amber-500' },
  completed: { label: 'Concluído', dot: 'bg-green-500' },
  partial: { label: 'Parcial', dot: 'bg-amber-500' },
  failed: { label: 'Falhou', dot: 'bg-red-500' },
}

export const STATUS_OPTIONS = Object.entries(STATUS_META).map(([value, m]) => ({
  value,
  label: m.label,
}))
