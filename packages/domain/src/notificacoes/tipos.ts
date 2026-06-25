// NOTIFICAÇÕES — catálogo TIPADO + janelas de coalescência. 05-specs §"Notificações".
//
// Os 12 tipos saem do enum `NotificacaoTipo` do schema (fonte da verdade). Cada
// tipo carrega:
//  - severidade default (info|aviso|erro — enum NotificacaoSeveridade);
//  - entidadeTipo alvo (p/ deep-link na UI);
//  - janelaMs de coalescência (POR-TIPO, não global): dois eventos do MESMO
//    tipo+entidade dentro da janela COALESCEM numa linha só (contador++), em vez
//    de virar duplicata. Janela curta p/ alarmes que repicam (chip piscando),
//    janela longa p/ avisos informativos;
//  - oposto (opcional): o tipo cuja emissão AUTO-RESOLVE este (estado contrário).
//    Ex.: o reaparecimento de cobertura resolve `grupo_descoberto`. Onde o "estado
//    oposto" não é outra notificação e sim a recuperação da própria entidade
//    (chip reconectou), `resolver()` é chamado direto pelo emissor do estado bom.
//  - titulo/corpo: textos default (a borda pode sobrescrever via payload).
//
// NOTA DE PERSISTÊNCIA (sem coluna nova): o schema `notificacao` só tem
// {tipo, severidade, titulo, corpo, payload, dedupKey, lida, criadoEm} + UNIQUE
// (conta, dedup_key). Os campos lógicos que os docs pedem — entidadeRef, contador,
// resolvidoEm, atualizadoEm, janela — moram no `payload` JSONB. Coalescência e
// auto-resolução manipulam esse payload via ON CONFLICT DO UPDATE / UPDATE.

import type { NotificationType, NotificationSeverity } from "@divulga/db";

/** Entidade-alvo da notificação (deep-link na UI). */
export type EntityType =
  | "chip"
  | "grupo"
  | "campaign"
  | "disparo"
  | "credential"
  | "invite_link"
  | "lote"
  | "template"
  | "conta";

export interface TypeSpec {
  severity: NotificationSeverity;
  entity: EntityType;
  /** Janela de coalescência em ms (por-tipo). */
  windowMs: number;
  /** Tipo cuja emissão auto-resolve este (estado oposto), se houver. */
  opposite?: NotificationType;
  title: string;
  body: string;
}

const MIN = 60_000;
const HORA = 60 * MIN;

/**
 * CATÁLOGO dos 12 tipos. Chaveado pelo enum do Prisma — `satisfies` garante
 * cobertura exaustiva: se o enum ganhar um tipo e o catálogo não, não compila.
 */
export const CATALOG = {
  // Pedido espera sem cobertura: o grupo não tem chip que possa enviar.
  // Coalescência longa (1 aviso por hora) — não floda a cada tentativa da fila.
  group_discovered: {
    severity: "warning",
    entity: "grupo",
    windowMs: 1 * HORA,
    title: "Grupo sem cobertura",
    body: "Há pedido aguardando, mas nenhum chip curado pode enviar neste grupo.",
  },

  // Chip caiu (loggedOut/forbidden/device_removed) — alarme que pode repicar.
  // Janela curta: piscadas viram "1 (×N)". Auto-resolvido por reconexão (resolver()).
  chip_dropped: {
    severity: "error",
    entity: "chip",
    windowMs: 5 * MIN,
    title: "Chip desconectado",
    body: "O número caiu. Reconecte lendo um novo QR.",
  },

  // Chip deslogado/banido (terminal) — pede QR novo.
  chip_logged_out: {
    severity: "error",
    entity: "chip",
    windowMs: 5 * MIN,
    title: "Chip deslogado",
    body: "O número foi deslogado/banido. Reconecte lendo um novo QR.",
  },

  // Teto de reconexões consecutivas estourou — chip estacionado.
  chip_parked: {
    severity: "error",
    entity: "chip",
    windowMs: 15 * MIN,
    title: "Chip estacionado",
    body: "Reconexões consecutivas demais. Reconecte manualmente.",
  },

  // Chave de conta ATIVA virou inválida em operação → campanha pausada.
  shopee_keys_failed: {
    severity: "error",
    entity: "credential",
    windowMs: 15 * MIN,
    title: "Chaves Shopee falharam",
    body: "As chaves da conta ficaram inválidas. Reconecte para retomar a campanha.",
  },

  // Número caiu após chamar send; reaper fechou "entregue" conservador.
  // Informativo (anti-duplicata já aplicado). Não auto-resolve.
  dispatch_uncertain: {
    severity: "warning",
    entity: "grupo",
    windowMs: 30 * MIN,
    title: "Despacho incerto",
    body: "Um envio pode ter saído sem confirmação. Fechado como entregue (sem reenvio).",
  },

  // Reverter com itens fora-da-janela / não-acionáveis (relatório parcial).
  revert_partial: {
    severity: "warning",
    entity: "lote",
    windowMs: 1 * HORA,
    title: "Reversão parcial",
    body: "Parte do lote não pôde ser revertida (fora da janela ou não acionável).",
  },

  // Falha-transitória Shopee esgotou o teto → resolução indisponível.
  resolution_unavailable: {
    severity: "warning",
    entity: "campaign",
    windowMs: 30 * MIN,
    title: "Resolução indisponível",
    body: "Não foi possível resolver o link Shopee. Reenfileire manualmente.",
  },

  // Token-bucket/circuit-breaker da chave central perto/aberto (global).
  quota_near: {
    severity: "warning",
    entity: "conta",
    windowMs: 30 * MIN,
    title: "Quota da chave central próxima",
    body: "A chave central Shopee está perto do limite. Envios podem desacelerar.",
  },

  // Membership apodreceu: o grupo perdeu o último chip com permissão de envio.
  // Auto-resolvido quando um chip volta a cobrir o grupo (resolver()).
  group_without_admin_chip: {
    severity: "warning",
    entity: "grupo",
    windowMs: 1 * HORA,
    title: "Grupo sem chip habilitado",
    body: "Nenhum chip curado participa mais deste grupo. Recure ou reatribua.",
  },

  // Template em uso foi removido — campanha/disparo que o referenciava precisa de outro.
  template_removed: {
    severity: "warning",
    entity: "template",
    windowMs: 1 * HORA,
    title: "Template removido",
    body: "Um template em uso foi removido. Escolha outro para as próximas montagens.",
  },

  // Grupo excluído pelo usuário com pedidos pendentes em voo (drenagem).
  group_deleted_pending: {
    severity: "info",
    entity: "grupo",
    windowMs: 1 * HORA,
    title: "Grupo excluído com pendências",
    body: "O grupo foi excluído, mas ainda há pedidos em voo sendo drenados.",
  },
} as const satisfies Record<NotificationType, TypeSpec>;

export type Type = keyof typeof CATALOG;
