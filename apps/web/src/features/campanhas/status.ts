// Mapeamentos de rótulo/cor (PT-BR) p/ os estados que a UI de campanha exibe.
// Centralizado aqui p/ a lista, o detalhe, o log e os lotes compartilharem.

// CampanhaStatus (status de produção): rascunho | ativa | pausada | arquivada.
export const statusCampanhaInfo: Record<string, { label: string; dot: string }> = {
  ativa: { label: 'Ativa', dot: 'bg-green-500' },
  pausada: { label: 'Pausada', dot: 'bg-amber-500' },
  rascunho: { label: 'Rascunho', dot: 'bg-muted-foreground' },
  arquivada: { label: 'Arquivada', dot: 'bg-muted-foreground' },
}

// Status por link postado (campanha.log → CampanhaLinkStatus.status). Os desfechos
// vêm do domínio (entregue / aguardando_cobertura / em_cooldown / ...). Mapeamos
// os conhecidos; qualquer outro cai no fallback neutro (DotBadge).
export const linkStatusInfo: Record<string, { label: string; dot: string }> = {
  entregue: { label: 'Entregue', dot: 'bg-green-500' },
  aguardando_cobertura: { label: 'Aguardando cobertura', dot: 'bg-sky-500' },
  em_cooldown: { label: 'Em cooldown', dot: 'bg-amber-500' },
  pendente: { label: 'Pendente', dot: 'bg-muted-foreground' },
  duplicado: { label: 'Duplicado', dot: 'bg-violet-500' },
  invalido: { label: 'Inválido', dot: 'bg-red-500' },
  falhou: { label: 'Falhou', dot: 'bg-red-500' },
  revogado: { label: 'Revogado', dot: 'bg-muted-foreground' },
}

// Estado dos pedidos agregados por lote (campanha.lotes → porEstado).
export const pedidoEstadoInfo: Record<string, { label: string; dot: string }> = {
  pendente: { label: 'Pendente', dot: 'bg-amber-500' },
  entregue: { label: 'Entregue', dot: 'bg-green-500' },
  nao_entregue: { label: 'Não entregue', dot: 'bg-muted-foreground' },
  cancelado: { label: 'Cancelado', dot: 'bg-muted-foreground' },
  revogado: { label: 'Revogado', dot: 'bg-red-500' },
}

// Desfecho de cada linha colada (campanha.links → resultadoPorLinha[].status).
export const colagemStatusInfo: Record<
  string,
  { label: string; dot: string }
> = {
  valido: { label: 'Disparado', dot: 'bg-green-500' },
  invalido: { label: 'Link inválido', dot: 'bg-red-500' },
  loja_nao_suportada: { label: 'Loja não suportada', dot: 'bg-amber-500' },
  resolucao_indisponivel: {
    label: 'Resolução indisponível',
    dot: 'bg-muted-foreground',
  },
}
