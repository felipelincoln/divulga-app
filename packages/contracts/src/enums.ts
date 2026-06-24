// Enums de status COMPARTILHADOS — vocabulário canônico que atravessa as
// fronteiras producer ↔ fila ↔ chips ↔ transporte.
//
// Fonte de verdade: fila-de-envios.md §"Estado terminal", arquitetura.md
// §"Contratos-chave" / §"Garantias", orquestracao-chips.md §"Resiliência",
// 03-api-contratos.md §"Status por grupo", 01-data-model.md §7/§10.
//
// Convenção: cada enum exporta (a) a tupla `as const` de valores, (b) o schema
// Zod, e (c) o tipo TS derivado — para reuso tanto em validação quanto em código.

import { z } from "zod";

// ───────────────────────────────────────────────────────────────────────────
// ORIGEM — qual producer gerou o pedido. Metadado OPACO: a fila e os chips NÃO
// ramificam por ela no caminho de envio; só o feedback terminal é roteado por
// origem de volta ao producer. (arquitetura.md §Contratos-chave)
// ───────────────────────────────────────────────────────────────────────────
export const ORIGEM_TIPO = ["campanha", "disparo_rapido"] as const;
export const origemTipoSchema = z.enum(ORIGEM_TIPO);
export type OrigemTipo = z.infer<typeof origemTipoSchema>;

// ───────────────────────────────────────────────────────────────────────────
// ESTADO DO PEDIDO (na fila) — `pendente` é o guarda-chuva cancelável;
// `entregue`/`nao_entregue` são os terminais; `cancelado` transita p/
// terminal nao_entregue. (fila-de-envios.md §Estado terminal)
// ───────────────────────────────────────────────────────────────────────────
export const PEDIDO_ESTADO = [
  "pendente",
  "cancelado",
  "entregue",
  "nao_entregue",
] as const;
export const pedidoEstadoSchema = z.enum(PEDIDO_ESTADO);
export type PedidoEstado = z.infer<typeof pedidoEstadoSchema>;

// SUB-ESTADO operacional dentro de `pendente` (fila-de-envios.md §Raias/Gating;
// 01-data-model.md §7 coluna sub_estado).
//   aguardando_janela    — gating de janela/intervalo ainda não liberou (não elegível)
//   aguardando_cobertura — raia sem consumidor (grupo descoberto/sem chip); espera indefinida
//   elegivel             — liberado e visível, ainda não puxado
//   em_lease             — puxado por um consumidor sob lease (invisível aos demais)
export const PEDIDO_SUB_ESTADO = [
  "aguardando_janela",
  "aguardando_cobertura",
  "elegivel",
  "em_lease",
] as const;
export const pedidoSubEstadoSchema = z.enum(PEDIDO_SUB_ESTADO);
export type PedidoSubEstado = z.infer<typeof pedidoSubEstadoSchema>;

// ───────────────────────────────────────────────────────────────────────────
// ESTADO TERMINAL — o desfecho que a fila reporta ao producer.
// ack = entregue; nack terminal = nao_entregue. (fila-de-envios.md §Conversa)
// ───────────────────────────────────────────────────────────────────────────
export const ESTADO_TERMINAL = ["entregue", "nao_entregue"] as const;
export const estadoTerminalSchema = z.enum(ESTADO_TERMINAL);
export type EstadoTerminal = z.infer<typeof estadoTerminalSchema>;

// ───────────────────────────────────────────────────────────────────────────
// STATUS POR GRUPO — o que campanha/disparo expõem na UI por grupo, agregando
// o feedback terminal + estados operacionais. (03-api-contratos.md §PAYLOADS,
// §1 log, §2 disparo)
//   entregue             — ✅ terminal
//   nao_entregue         — ❌ terminal (falha definitiva ou cancelado)
//   aguardando_cobertura — grupo descoberto / sem chip elegível ainda
//   em_cooldown          — barrado pela reserva de cooldown (só campanha)
//   descoberto           — nenhum chip participa do grupo (avisado ao usuário)
// ───────────────────────────────────────────────────────────────────────────
export const STATUS_GRUPO = [
  "entregue",
  "nao_entregue",
  "aguardando_cobertura",
  "em_cooldown",
  "descoberto",
] as const;
export const statusGrupoSchema = z.enum(STATUS_GRUPO);
export type StatusGrupo = z.infer<typeof statusGrupoSchema>;

// ───────────────────────────────────────────────────────────────────────────
// FASE DE DESPACHO — separa pré-envio de pós-envio no reaper de número morto.
// `send_chamado` é marcado LOGO ANTES de invocar o transporte.
// (orquestracao-chips.md §Resiliência; arquitetura.md §Despacho)
//   nao_despachado — pedido ainda livre p/ failover (sem registro de despacho)
//   despachado     — commit durável gravado (preso ao número), send AINDA não chamado
//   send_chamado   — transporte invocado; queda agora ⇒ despacho_incerto (fecha entregue)
// ───────────────────────────────────────────────────────────────────────────
export const FASE_DESPACHO = [
  "nao_despachado",
  "despachado",
  "send_chamado",
] as const;
export const faseDespachoSchema = z.enum(FASE_DESPACHO);
export type FaseDespacho = z.infer<typeof faseDespachoSchema>;

// ───────────────────────────────────────────────────────────────────────────
// ESTADO DA SESSÃO DO CHIP — derivado de onQr/onOpen/onLoggedOut + estacionado.
// (integracao-zap.md §Sessão / §Resiliência; 01-data-model.md §1)
// ───────────────────────────────────────────────────────────────────────────
export const ESTADO_SESSAO = [
  "desconectado",
  "qr_pendente",
  "aberto",
  "deslogado",
  "estacionado",
] as const;
export const estadoSessaoSchema = z.enum(ESTADO_SESSAO);
export type EstadoSessao = z.infer<typeof estadoSessaoSchema>;

// ───────────────────────────────────────────────────────────────────────────
// CLASSE DE DESCONECTÃO — baldes de statusCode do close. (integracao-zap.md
// §Resiliência & ban)
//   terminal    — 401/403/device_removed: NÃO reconecta, descarta cred, pede QR
//   replaced    — 440 connectionReplaced: reconecta no máximo 1×, senão alarme
//   restart     — 515 restartRequired: reconecta já
//   transitorio — 408/428/503/500 badSession: backoff exp. (teto 60s) + jitter
// ───────────────────────────────────────────────────────────────────────────
export const CLASSE_DESCONEXAO = [
  "terminal",
  "replaced",
  "restart",
  "transitorio",
] as const;
export const classeDesconexaoSchema = z.enum(CLASSE_DESCONEXAO);
export type ClasseDesconexao = z.infer<typeof classeDesconexaoSchema>;

// ───────────────────────────────────────────────────────────────────────────
// ERRO SÍNCRONO DO SEND — o transporte recusa síncrono, sem ack, sem consumir.
// (integracao-zap.md §Envio)
//   NotConnected      — socket não está `open` (fechado/reconectando/estacionado)
//   NotParticipant    — número não participa mais do grupo (saiu/removido)
//   SendFailed        — falha crua do sendMessage (outros)
// ───────────────────────────────────────────────────────────────────────────
export const SEND_ERRO = ["NotConnected", "NotParticipant", "SendFailed"] as const;
export const sendErroSchema = z.enum(SEND_ERRO);
export type SendErro = z.infer<typeof sendErroSchema>;

// ───────────────────────────────────────────────────────────────────────────
// ERRO DE LEITURA DE GRUPO — leitura via chip ADMIN (groupInviteCode/groupMetadata)
// p/ o roteador-de-convite. Recusa síncrona, sem efeito. (roteador-de-convite.md
// §Conversa com "Transporte/zap"; integracao-zap.md §Gaps versão-sensível)
//   NotConnected — socket não está `open` (fechado/reconectando/estacionado)
//   NotAdmin     — este número não é admin no grupo (groupInviteCode rejeita)
//   SemCodigo    — groupInviteCode devolveu vazio (sem code disponível)
//   ReadFailed   — falha crua da leitura (groupMetadata/groupInviteCode, outros)
// ───────────────────────────────────────────────────────────────────────────
export const GRUPO_LEITURA_ERRO = [
  "NotConnected",
  "NotAdmin",
  "SemCodigo",
  "ReadFailed",
] as const;
export const grupoLeituraErroSchema = z.enum(GRUPO_LEITURA_ERRO);
export type GrupoLeituraErro = z.infer<typeof grupoLeituraErroSchema>;
