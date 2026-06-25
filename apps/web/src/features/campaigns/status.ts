// Label/color mappings (PT-BR) for the states the campaign UI displays.
// Centralized here so the list, the detail, the log and the batches can share.

// CampaignStatus (production status): draft | active | paused | archived.
export const campaignStatusInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativa', dot: 'bg-green-500' },
  paused: { label: 'Pausada', dot: 'bg-amber-500' },
  draft: { label: 'Rascunho', dot: 'bg-muted-foreground' },
  archived: { label: 'Arquivada', dot: 'bg-muted-foreground' },
}

// Status per posted link (campaigns.log → CampaignLinkStatus.status). The outcomes
// come from the domain (delivered / awaiting_coverage / in_cooldown / ...). We map
// the known ones; any other falls into the neutral fallback (DotBadge).
export const linkStatusInfo: Record<string, { label: string; dot: string }> = {
  delivered: { label: 'Entregue', dot: 'bg-green-500' },
  awaiting_coverage: { label: 'Aguardando cobertura', dot: 'bg-sky-500' },
  in_cooldown: { label: 'Em cooldown', dot: 'bg-amber-500' },
  pending: { label: 'Pendente', dot: 'bg-muted-foreground' },
  duplicate: { label: 'Duplicado', dot: 'bg-violet-500' },
  invalid: { label: 'Inválido', dot: 'bg-red-500' },
  failed: { label: 'Falhou', dot: 'bg-red-500' },
  revoked: { label: 'Revogado', dot: 'bg-muted-foreground' },
}

// State of the jobs aggregated per batch (campaigns.batches → perState).
export const jobStateInfo: Record<string, { label: string; dot: string }> = {
  pending: { label: 'Pendente', dot: 'bg-amber-500' },
  delivered: { label: 'Entregue', dot: 'bg-green-500' },
  not_delivered: { label: 'Não entregue', dot: 'bg-muted-foreground' },
  cancelled: { label: 'Cancelado', dot: 'bg-muted-foreground' },
  revoked: { label: 'Revogado', dot: 'bg-red-500' },
}

// Outcome of each pasted line (campaigns.links → resultPerLine[].status).
export const pasteStatusInfo: Record<
  string,
  { label: string; dot: string }
> = {
  valid: { label: 'Disparado', dot: 'bg-green-500' },
  invalid: { label: 'Link inválido', dot: 'bg-red-500' },
  store_not_supported: { label: 'Loja não suportada', dot: 'bg-amber-500' },
  resolution_unavailable: {
    label: 'Resolução indisponível',
    dot: 'bg-muted-foreground',
  },
}
