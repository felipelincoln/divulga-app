// PRODUCERS — tipos compartilhados (snapshot da campanha + deps + resultados).
//
// A camada producers é a PONTE entre os mecanismos prontos (@divulga/shopee,
// @divulga/domain montagem, @divulga/db) e o substrato @divulga/queue. Ela SÓ
// ESCREVE (resolve, reserva, monta, grava pedido+outbox) — nunca puxa da fila.

import type { PrismaClient } from "@divulga/db";
import type { ShopeeClient } from "@divulga/shopee";
import type { ContaId, GrupoId } from "@divulga/queue";
import type { DisparoId } from "@divulga/contracts";
import type { NotificacoesPort } from "../notificacoes/port.js";
import type {
  Cupom,
  PreviewConfig,
  VariavelLib,
} from "../montagem/tipos.js";

/** Dependências compartilhadas por todo o pipeline de producers. */
export interface PipelineDeps {
  shopee: ShopeeClient;
  db: PrismaClient;
  /**
   * Porta de notificações (efeito colateral aditivo). Default = no-op. Emite:
   *  - `resolucao_indisponivel` (entidade=campanha) quando o link Shopee não
   *    resolve por falha transitória (a campanha reagenda/reenfileira);
   *  - `chaves_shopee_falharam` (entidade=credencial) quando `gerarLinkAfiliado`
   *    lança `chaves_invalidas` em operação (a campanha pausa, nunca cai pra
   *    genérico em silêncio).
   * Best-effort; NÃO altera o retorno/throw do pipeline.
   */
  notif?: NotificacoesPort;
  /**
   * Porta de CLICK-TRACKING (efeito aditivo no link do post). Embrulha o link
   * REAL do produto (genérico OU afiliado) no redirect_wrapper e devolve a URL
   * curta `/r/:batch/:grupo/:token` — é ELA que vai no post, não o link cru. O
   * redirector faz 302 pro `destino` e conta o clique (metricas.md §atribuição).
   *
   * Get-or-create idempotente por (batch_id=campanha, grupo_id): a borda liga
   * isto a `obterOuCriarWrapper` + um WrapperStore Prisma (dentro de withConta).
   * Roda FORA da TX do grupo (idempotente por par). DEFAULT ausente → o pipeline
   * cai pro link cru (degradação graciosa: postar sem tracking > não postar).
   */
  wrapper?: WrapperPort;
  /** Relógio injetável (testes determinísticos). Default = Date.now. */
  now?: () => Date;
}

/**
 * Embrulha um link real no redirect_wrapper e devolve a URL `/r/` pronta pro
 * post. `batchId` = campanha_id; `destino` = link real (genérico/afiliado).
 * `produtoCanonicoId` refina a CHAVE do wrapper (destino+slug por PRODUTO): sem
 * ele, todos os produtos da mesma campanha reusariam o wrapper do 1º produto.
 * Disparo rápido (sem produto) usa '' quando embrulha links.
 */
export interface WrapperPort {
  (p: {
    contaId: string;
    batchId: string;
    grupoId: string;
    produtoCanonicoId: string;
    destino: string;
  }): Promise<string>;
}

/**
 * Snapshot da campanha JÁ carregado do banco — tudo que o pipeline precisa p/
 * resolver/montar/fan-out sem reabrir queries. A camada de API monta isto.
 */
export interface CampanhaSnapshot {
  campanhaId: string;
  contaId: ContaId;
  /** grupos-alvo elegíveis (já filtrados por membership/curadoria pela API). */
  grupos: GrupoId[];
  /** corpo + version do template (já validado na edição; a montagem revalida). */
  template: { corpo: string; version: number };
  variaveis: readonly VariavelLib[];
  cupom?: Cupom | null;
  preview: PreviewConfig;
  /** card (preview de link) vs mídia (arquivo de imagem). */
  previewModo: "card" | "midia";
  /** política de agendamento que viaja no pedido (janela/dias/intervalo). */
  politica?: {
    janela: { inicio: string; fim: string };
    dias_semana: number[];
    intervalo_seg: number;
  };
  /** converter p/ link de afiliado da conta (só com chaves da conta). */
  converterAfiliado: boolean;
  /** duração do ciclo de cooldown em ms (override da campanha ?? conta). */
  cooldownDuracaoMs: number;
}

/** Entrada do pipeline de 1 link (compartilhado: ingestão ↔ colagem). */
export interface ProcessarLinkEntrada {
  contaId: ContaId;
  campanha: CampanhaSnapshot;
  linkCru: string;
  /** se veio da ingestão (p/ reação) — opcional. */
  linkStatusId?: string;
}

/** Saída do pipeline — contadores p/ a reação monotônica. */
export interface ProcessarLinkResultado {
  desfecho: "resolvido" | "link_invalido" | "erro_transitorio";
  produtoCanonicoId?: string;
  /** alvos elegíveis (membership/curadoria ok). */
  gruposEsperados: number;
  /** efetivamente viraram pedido+outbox. */
  gruposDisparados: number;
  /** pulados por reserva já existente no ciclo. */
  gruposEmCooldown: number;
  /** dedup por produto canônico (no-op): todas as reservas já tomadas. */
  jaProcessado: boolean;
  /**
   * Ciclo de cooldown do fan-out (= o `ciclo` das reservas geradas). O link-status
   * o grava p/ o handler terminal casar a linha por (campanha×produto×ciclo).
   * Ausente quando não houve resolução (link inválido / transitório / sem produto).
   */
  ciclo?: bigint;
}

/** Entrada do disparo rápido (passagem-livre). */
export interface DisparoRapidoEntrada {
  contaId: ContaId;
  /** idempotency-key gerada NO CLIENTE (cobre double-click/replay). */
  disparoId: DisparoId;
  /** crua → vira post.texto. */
  mensagem: string;
  /** opcional (imagem/vídeo/doc). */
  midia?: {
    tipo: "imagem" | "video" | "documento";
    ref: string;
    mimetype?: string;
    caption?: string;
  };
  /** grupos ad-hoc. */
  grupos: GrupoId[];
}

/** Mensagem inbound do grupo de entrada (borda do transporte). */
export interface InboundMsg {
  contaId: ContaId;
  /** @g.us do grupo de entrada. */
  grupoEntradaJid: string;
  /** id do wire WhatsApp. */
  messageId: string;
  /** key p/ aplicar react depois (opaco). */
  key: unknown;
  /** corpo da mensagem (contém o link). */
  texto: string;
  /** qual chip recebeu (cross-chip dedup). */
  chipId: string;
}
