// @divulga/domain — módulo NOTIFICAÇÕES. 05-specs §"Notificações".
//
// Registro durável e in-app dos "avisa o usuário" dos docs. Tabela única
// `notificacao` (enum NotificacaoTipo × NotificacaoSeveridade). API:
//
//   emitir()          — cria OU coalesce (ON CONFLICT DO UPDATE, contador++);
//                       dedup_key = hash(tipo × entidade × janela-por-tipo);
//                       gate de relevância por tipo (grupo_descoberto exige
//                       pedido esperando sem cobertura).
//   resolver()        — auto-resolução pelo estado oposto (resolvidoEm).
//   listar()          — paginado por cursor, filtrável por lida.
//   contarNaoLidas()  — badge do sino.
//   marcarLida()/marcarTodasLidas().
//   onNotificacao()   — hook p/ a borda SSE (apps/api, fase front).
//
// O barrel raiz (packages/domain/src/index.ts) será fiado depois — este é o
// index próprio do módulo.

export {
  emitir,
  resolver,
  listar,
  contarNaoLidas,
  marcarLida,
  marcarTodasLidas,
  dedupKeyPadrao,
} from "./notificacoes.js";
export type {
  NotificacoesDeps,
  EmitirEntrada,
  EmitirResultado,
  ResolverEntrada,
  ListarEntrada,
  ListarResultado,
  NotificacaoView,
} from "./notificacoes.js";

export { CATALOGO } from "./tipos.js";
export type { SpecTipo, Tipo, EntidadeTipo } from "./tipos.js";

export { hub, onNotificacao, NotificacaoHub } from "./hook.js";
export type {
  NotificacaoCallback,
  NotificacaoEvento,
  NotificacaoEventoKind,
} from "./hook.js";

export { NOTIF_NOOP } from "./port.js";
export type {
  NotificacoesPort,
  NotificarEntrada,
  ResolverNotificacaoEntrada,
} from "./port.js";
