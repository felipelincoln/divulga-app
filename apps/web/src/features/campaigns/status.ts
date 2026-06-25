// Mapeamentos de rótulo/cor (PT-BR) p/ os estados que a UI de campanha exibe.
// Centralizado aqui p/ a lista, o detalhe, o log e os lotes compartilharem.

// CampanhaStatus (status de produção): rascunho | ativa | pausada | arquivada.
export const campaignStatusInfo: Record<string, { label: string; dot: string }> = {
  active: { label: 'Ativa', dot: 'bg-green-500' },
  paused: { label: 'Pausada', dot: 'bg-amber-500' },
  draft: { label: 'Rascunho', dot: 'bg-muted-foreground' },
  archived: { label: 'Arquivada', dot: 'bg-muted-foreground' },
}

// Status por link postado (campanha.log → CampanhaLinkStatus.status). Os desfechos
// vêm do domínio (entregue / aguardando_cobertura / em_cooldown / ...). Mapeamos
// os conhecidos; qualquer outro cai no fallback neutro (DotBadge).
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

// Estado dos pedidos agregados por lote (campanha.lotes → porEstado).
export const jobStateInfo: Record<string, { label: string; dot: string }> = {
  pending: { label: 'Pendente', dot: 'bg-amber-500' },
  delivered: { label: 'Entregue', dot: 'bg-green-500' },
  not_delivered: { label: 'Não entregue', dot: 'bg-muted-foreground' },
  cancelled: { label: 'Cancelado', dot: 'bg-muted-foreground' },
  revoked: { label: 'Revogado', dot: 'bg-red-500' },
}

// Desfecho de cada linha colada (campanha.links → resultadoPorLinha[].status).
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
