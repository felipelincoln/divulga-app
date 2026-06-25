// REDIRECT — portas (ports) que a lógica de clique depende.
//
// A lógica de clique é PURA e testável: não importa Prisma nem Fastify. Recebe
// estas portas por injeção; a borda (apps/redirector) implementa os adapters
// reais contra @divulga/db. Os testes injetam fakes em memória → exercitam toda
// a lógica (token, append-only, 302, 404) sem subir Postgres nem servidor.

/** Hash pseudônimo do clicante (ua/ip) — calculado na borda, opaco aqui. */
export interface ClickSignature {
  uaHash?: string | null;
  ipHash?: string | null;
}

/** Wrapper de produto resolvido (redirect_wrapper) — par canônico + destino. */
export interface ResolvedWrapper {
  accountId: string;
  batchId: string;
  groupId: string;
  /** Link real do produto (reconstruído do par canônico, NUNCA o originUrl colado). */
  destination: string;
}

/** Evento de clique de PRODUTO a gravar (APPEND-ONLY) em clique_evento. */
export interface ProductClickEvent {
  accountId: string;
  batchId: string;
  groupId: string;
  ts: Date;
  uaHash?: string | null;
  ipHash?: string | null;
}

/** Evento de clique de CONVITE/captação (APPEND-ONLY) em convite_clique_evento. */
export interface InviteClickEvent {
  accountId: string;
  inviteLinkId: string;
  sourceLabel?: string | null;
  ts: Date;
  routedToGroupId: string | null;
  noEligibleGroup: boolean;
}

/** Convite de grupo resolvido (grupo_invite_cache) p/ o 302 final. */
export interface ResolvedInvite {
  groupId: string;
  inviteCode: string;
}

/** Link de convite resolvido (convite_link + segredo p/ elegibilidade). */
export interface ResolvedInviteLink {
  accountId: string;
  inviteLinkId: string;
  sourceLabel?: string | null;
}

// ─── Portas (implementadas na borda contra o banco; fakes nos testes) ───

export interface WrapperPort {
  /** Resolve o wrapper pelo slug (= id, o segmento da rota /r/:slug). null → 404. */
  resolve(slug: string): Promise<ResolvedWrapper | null>;
}

export interface ClickPort {
  /** APPEND-ONLY: insere um clique_evento de produto. Nunca atualiza/dedup. */
  saveProduct(ev: ProductClickEvent): Promise<void>;
}

export interface InvitePort {
  /** Resolve o link de convite pelo slug. null → 404. */
  resolveLink(inviteLinkId: string): Promise<ResolvedInviteLink | null>;
  /**
   * Escolhe o convite do MELHOR grupo elegível do link (do grupo_invite_cache).
   * null → sem grupo elegível (página de espera). A escolha de "melhor grupo" +
   * reserva otimista é do roteador-de-convite (fora deste módulo).
   */
  chooseInvite(inviteLinkId: string): Promise<ResolvedInvite | null>;
  /** APPEND-ONLY: insere um convite_clique_evento. */
  saveCapture(ev: InviteClickEvent): Promise<void>;
}

/** Resultado HTTP que a borda traduz em resposta (sem acoplar a Fastify). */
export type Result =
  | { type: "redirect"; location: string }
  | { type: "espera"; location: string } // sem grupo elegível (302 p/ página de espera)
  | { type: "nao_encontrado" }; // 404
