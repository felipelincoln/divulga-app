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

import type { NotificacaoTipo, NotificacaoSeveridade } from "@divulga/db";

/** Entidade-alvo da notificação (deep-link na UI). */
export type EntidadeTipo =
  | "chip"
  | "grupo"
  | "campanha"
  | "disparo"
  | "credencial"
  | "link_convite"
  | "lote"
  | "template"
  | "conta";

export interface SpecTipo {
  severidade: NotificacaoSeveridade;
  entidade: EntidadeTipo;
  /** Janela de coalescência em ms (por-tipo). */
  janelaMs: number;
  /** Tipo cuja emissão auto-resolve este (estado oposto), se houver. */
  oposto?: NotificacaoTipo;
  titulo: string;
  corpo: string;
}

const MIN = 60_000;
const HORA = 60 * MIN;

/**
 * CATÁLOGO dos 12 tipos. Chaveado pelo enum do Prisma — `satisfies` garante
 * cobertura exaustiva: se o enum ganhar um tipo e o catálogo não, não compila.
 */
export const CATALOGO = {
  // Pedido espera sem cobertura: o grupo não tem chip que possa enviar.
  // Coalescência longa (1 aviso por hora) — não floda a cada tentativa da fila.
  grupo_descoberto: {
    severidade: "aviso",
    entidade: "grupo",
    janelaMs: 1 * HORA,
    titulo: "Grupo sem cobertura",
    corpo: "Há pedido aguardando, mas nenhum chip curado pode enviar neste grupo.",
  },

  // Chip caiu (loggedOut/forbidden/device_removed) — alarme que pode repicar.
  // Janela curta: piscadas viram "1 (×N)". Auto-resolvido por reconexão (resolver()).
  chip_caiu: {
    severidade: "erro",
    entidade: "chip",
    janelaMs: 5 * MIN,
    titulo: "Chip desconectado",
    corpo: "O número caiu. Reconecte lendo um novo QR.",
  },

  // Chip deslogado/banido (terminal) — pede QR novo.
  chip_deslogado: {
    severidade: "erro",
    entidade: "chip",
    janelaMs: 5 * MIN,
    titulo: "Chip deslogado",
    corpo: "O número foi deslogado/banido. Reconecte lendo um novo QR.",
  },

  // Teto de reconexões consecutivas estourou — chip estacionado.
  chip_estacionado: {
    severidade: "erro",
    entidade: "chip",
    janelaMs: 15 * MIN,
    titulo: "Chip estacionado",
    corpo: "Reconexões consecutivas demais. Reconecte manualmente.",
  },

  // Chave de conta ATIVA virou inválida em operação → campanha pausada.
  chaves_shopee_falharam: {
    severidade: "erro",
    entidade: "credencial",
    janelaMs: 15 * MIN,
    titulo: "Chaves Shopee falharam",
    corpo: "As chaves da conta ficaram inválidas. Reconecte para retomar a campanha.",
  },

  // Número caiu após chamar send; reaper fechou "entregue" conservador.
  // Informativo (anti-duplicata já aplicado). Não auto-resolve.
  despacho_incerto: {
    severidade: "aviso",
    entidade: "grupo",
    janelaMs: 30 * MIN,
    titulo: "Despacho incerto",
    corpo: "Um envio pode ter saído sem confirmação. Fechado como entregue (sem reenvio).",
  },

  // Reverter com itens fora-da-janela / não-acionáveis (relatório parcial).
  reverter_parcial: {
    severidade: "aviso",
    entidade: "lote",
    janelaMs: 1 * HORA,
    titulo: "Reversão parcial",
    corpo: "Parte do lote não pôde ser revertida (fora da janela ou não acionável).",
  },

  // Falha-transitória Shopee esgotou o teto → resolução indisponível.
  resolucao_indisponivel: {
    severidade: "aviso",
    entidade: "campanha",
    janelaMs: 30 * MIN,
    titulo: "Resolução indisponível",
    corpo: "Não foi possível resolver o link Shopee. Reenfileire manualmente.",
  },

  // Token-bucket/circuit-breaker da chave central perto/aberto (global).
  quota_proxima: {
    severidade: "aviso",
    entidade: "conta",
    janelaMs: 30 * MIN,
    titulo: "Quota da chave central próxima",
    corpo: "A chave central Shopee está perto do limite. Envios podem desacelerar.",
  },

  // Membership apodreceu: o grupo perdeu o último chip com permissão de envio.
  // Auto-resolvido quando um chip volta a cobrir o grupo (resolver()).
  grupo_sem_chip_admin: {
    severidade: "aviso",
    entidade: "grupo",
    janelaMs: 1 * HORA,
    titulo: "Grupo sem chip habilitado",
    corpo: "Nenhum chip curado participa mais deste grupo. Recure ou reatribua.",
  },

  // Template em uso foi removido — campanha/disparo que o referenciava precisa de outro.
  template_removido: {
    severidade: "aviso",
    entidade: "template",
    janelaMs: 1 * HORA,
    titulo: "Template removido",
    corpo: "Um template em uso foi removido. Escolha outro para as próximas montagens.",
  },

  // Grupo excluído pelo usuário com pedidos pendentes em voo (drenagem).
  grupo_excluido_pendentes: {
    severidade: "info",
    entidade: "grupo",
    janelaMs: 1 * HORA,
    titulo: "Grupo excluído com pendências",
    corpo: "O grupo foi excluído, mas ainda há pedidos em voo sendo drenados.",
  },
} as const satisfies Record<NotificacaoTipo, SpecTipo>;

export type Tipo = keyof typeof CATALOGO;
