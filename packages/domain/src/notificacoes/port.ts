// NOTIFICAÇÕES — PORTA (port) estreita p/ os emissores espalhados pelo domínio.
//
// Os módulos JÁ PRONTOS (chips/sessao, reaper, controles/reverter, producers,
// shopee) precisam EMITIR/RESOLVER notificações como EFEITO COLATERAL, sem se
// acoplar à máquina pesada de `emitir()` (que carrega db + RLS + SQL cru). Em vez
// de injetar `NotificacoesDeps` em cada um, injetamos esta porta MÍNIMA, já ligada
// à conta — uma fachada que a borda (apps/api / runner) preenche com um adaptador
// sobre `emitir`/`resolver`.
//
// CONTRATO ADITIVO: todo emissor recebe a porta como dep OPCIONAL e, na ausência,
// usa `NOTIF_NOOP` (não faz nada). Assim os testes atuais — que não passam a porta
// — seguem verdes; o emissor só dispara quando a borda o fia. A fase de integração
// liga `NotificacoesPort` ao módulo real (ver index do módulo).

import type { NotificacaoTipo, NotificacaoSeveridade } from "@divulga/db";

/** Entrada de emissão já SEM contaId (a porta é criada ligada à conta). */
export interface NotificarEntrada {
  tipo: NotificacaoTipo;
  /** Referência da entidade-alvo (chipId/grupoId/credencial/conta/lote...). */
  entidadeRef: string;
  severidade?: NotificacaoSeveridade;
  titulo?: string;
  corpo?: string;
  dedupKey?: string;
  payload?: Record<string, unknown>;
}

/** Entrada de auto-resolução (estado oposto) já SEM contaId. */
export interface ResolverNotificacaoEntrada {
  tipo: NotificacaoTipo;
  entidadeRef: string;
  dedupKey?: string;
}

/**
 * Porta estreita injetada nos emissores. Best-effort: a implementação real (na
 * borda) NÃO deve propagar throw p/ não derrubar o fluxo de negócio — emitir uma
 * notificação é efeito colateral, nunca parte do caminho crítico.
 */
export interface NotificacoesPort {
  emitir(e: NotificarEntrada): Promise<void>;
  resolver(e: ResolverNotificacaoEntrada): Promise<void>;
}

/** Porta nula: o default de todo emissor. Não faz nada (sem borda fiada). */
export const NOTIF_NOOP: NotificacoesPort = {
  async emitir() {
    /* no-op */
  },
  async resolver() {
    /* no-op */
  },
};
