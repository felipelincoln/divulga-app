// @divulga/domain — regras de negócio: campanha + chips sobre fila/transporte,
// 2 rotas de envio (campanha / disparo rápido), piso de cadência por chip.
// Stub: casos de uso reais chegam na fase de domínio.

export const PACKAGE_NAME = "@divulga/domain";

// Módulo CHIPS — consumo / despacho atômico / cadência / reaper / atribuição / sessão.
export * from "./chips/index.js";

// Módulo MONTAGEM — render hermética/determinística do post (template + cupom +
// variáveis + prévia) → Post de @divulga/contracts.
export * from "./montagem/index.js";

// Módulo PRODUCERS — a ponte producer→fila: campanha (pipeline+reação), disparo
// rápido, relay outbox→fila, ingestão. SÓ ESCREVE (resolve/reserva/monta/grava).
export * from "./producers/index.js";

// Módulo CONTROLES — Forçar (ignora cooldown, forcado_seq) + Reverter (cancel por
// batch_id + revoke + revogar-ao-confirmar), idempotentes.
export * from "./controles/index.js";

// Módulo MÉTRICAS — agregações read-only rotuladas por confiabilidade (clique firme,
// comissão defasada por conversionId, recibo piso) + funil + captação.
export * from "./metricas/index.js";

// Módulo ROTEADOR — convite: links ilimitados (subconjunto de grupos), melhor-grupo
// com reserva otimista + invite_cache.
export * from "./roteador/index.js";

// Módulo NOTIFICAÇÕES — in-app: 12 tipos, coalescência por dedup_key, auto-resolução
// por estado oposto, list/unread + porta NotificacoesPort + hook p/ a borda SSE.
export * from "./notificacoes/index.js";

// (redirect fica em subpath export @divulga/domain/redirect — usado pelo apps/redirector)
