// Label/color mappings (PT-BR) for the states the campaign UI displays.
// Centralized here so the list, the detail, the log and the batches can share.

// CampaignStatus (production status): draft | active | paused | archived.
export const campaignStatusInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativa', dot: 'bg-green-500' },
  paused: { label: 'Pausada', dot: 'bg-amber-500' },
  draft: { label: 'Rascunho', dot: 'bg-muted-foreground' },
  archived: { label: 'Arquivada', dot: 'bg-muted-foreground' },
}

// State of each per-dispatch job (campaigns.dispatches → row.state, the Job
// state). We map the known ones; any other falls into the neutral fallback.
export const jobStateInfo: Record<string, { label: string; dot: string }> = {
  pending: { label: 'Pendente', dot: 'bg-amber-500' },
  delivered: { label: 'Entregue', dot: 'bg-green-500' },
  not_delivered: { label: 'Não entregue', dot: 'bg-muted-foreground' },
  cancelled: { label: 'Cancelado', dot: 'bg-muted-foreground' },
  revoked: { label: 'Revogado', dot: 'bg-red-500' },
}
