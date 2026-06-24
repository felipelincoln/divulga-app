// REDIRECT — portas (ports) que a lógica de clique depende.
//
// A lógica de clique é PURA e testável: não importa Prisma nem Fastify. Recebe
// estas portas por injeção; a borda (apps/redirector) implementa os adapters
// reais contra @divulga/db. Os testes injetam fakes em memória → exercitam toda
// a lógica (token, append-only, 302, 404) sem subir Postgres nem servidor.

/** Hash pseudônimo do clicante (ua/ip) — calculado na borda, opaco aqui. */
export interface CliqueAssinatura {
  uaHash?: string | null;
  ipHash?: string | null;
}

/** Wrapper de produto resolvido (redirect_wrapper) — par canônico + destino. */
export interface WrapperResolvido {
  contaId: string;
  batchId: string;
  grupoId: string;
  /** Link real do produto (reconstruído do par canônico, NUNCA o originUrl colado). */
  destino: string;
}

/** Evento de clique de PRODUTO a gravar (APPEND-ONLY) em clique_evento. */
export interface CliqueProdutoEvento {
  contaId: string;
  batchId: string;
  grupoId: string;
  ts: Date;
  uaHash?: string | null;
  ipHash?: string | null;
}

/** Evento de clique de CONVITE/captação (APPEND-ONLY) em convite_clique_evento. */
export interface CliqueConviteEvento {
  contaId: string;
  conviteLinkId: string;
  origemLabel?: string | null;
  ts: Date;
  roteadoParaGrupoId: string | null;
  semGrupoElegivel: boolean;
}

/** Convite de grupo resolvido (grupo_invite_cache) p/ o 302 final. */
export interface ConviteResolvido {
  grupoId: string;
  inviteCode: string;
}

/** Link de convite resolvido (convite_link + segredo p/ elegibilidade). */
export interface ConviteLinkResolvido {
  contaId: string;
  conviteLinkId: string;
  origemLabel?: string | null;
}

// ─── Portas (implementadas na borda contra o banco; fakes nos testes) ───

export interface WrapperPort {
  /** Resolve o wrapper pelo par (batch_id, grupo_id). null → 404. */
  resolver(batchId: string, grupoId: string): Promise<WrapperResolvido | null>;
}

export interface CliquePort {
  /** APPEND-ONLY: insere um clique_evento de produto. Nunca atualiza/dedup. */
  gravarProduto(ev: CliqueProdutoEvento): Promise<void>;
}

export interface ConvitePort {
  /** Resolve o link de convite pelo slug. null → 404. */
  resolverLink(conviteLinkId: string): Promise<ConviteLinkResolvido | null>;
  /**
   * Escolhe o convite do MELHOR grupo elegível do link (do grupo_invite_cache).
   * null → sem grupo elegível (página de espera). A escolha de "melhor grupo" +
   * reserva otimista é do roteador-de-convite (fora deste módulo).
   */
  escolherConvite(conviteLinkId: string): Promise<ConviteResolvido | null>;
  /** APPEND-ONLY: insere um convite_clique_evento. */
  gravarCaptacao(ev: CliqueConviteEvento): Promise<void>;
}

/** Resultado HTTP que a borda traduz em resposta (sem acoplar a Fastify). */
export type Resultado =
  | { tipo: "redirect"; location: string }
  | { tipo: "espera"; location: string } // sem grupo elegível (302 p/ página de espera)
  | { tipo: "nao_encontrado" }; // 404
