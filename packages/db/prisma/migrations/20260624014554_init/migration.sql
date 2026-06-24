-- CreateEnum
CREATE TYPE "EstadoCiclo" AS ENUM ('ativo', 'desabilitado', 'arquivado');

-- CreateEnum
CREATE TYPE "ContaStatus" AS ENUM ('ativa', 'suspensa');

-- CreateEnum
CREATE TYPE "EstadoSessao" AS ENUM ('desconectado', 'qr_pendente', 'aberto', 'deslogado', 'estacionado');

-- CreateEnum
CREATE TYPE "EstadoRampa" AS ENUM ('aquecendo', 'aquecido');

-- CreateEnum
CREATE TYPE "GrupoMembership" AS ENUM ('descoberto', 'ativo', 'saiu', 'cheio', 'curado', 'inelegivel');

-- CreateEnum
CREATE TYPE "CampanhaFonte" AS ENUM ('grupo_entrada', 'colagem');

-- CreateEnum
CREATE TYPE "PreviewImagem" AS ENUM ('original', 'paisagem');

-- CreateEnum
CREATE TYPE "PreviewModo" AS ENUM ('card', 'midia');

-- CreateEnum
CREATE TYPE "CampanhaStatus" AS ENUM ('rascunho', 'ativa', 'pausada', 'arquivada');

-- CreateEnum
CREATE TYPE "LinkStatus" AS ENUM ('recebido', 'nao_disparou', 'concluido', 'parcial', 'em_andamento');

-- CreateEnum
CREATE TYPE "ReacaoAplicada" AS ENUM ('ampulheta', 'check', 'warn', 'x');

-- CreateEnum
CREATE TYPE "ResolucaoDesfecho" AS ENUM ('resolvido', 'invalido_definitivo', 'falha_transitoria');

-- CreateEnum
CREATE TYPE "ChaveShopeeEstado" AS ENUM ('ativa', 'invalida', 'revogada', 'sem_acesso');

-- CreateEnum
CREATE TYPE "CupomTipo" AS ENUM ('fixo_reais', 'percentual');

-- CreateEnum
CREATE TYPE "CupomStatus" AS ENUM ('ativo', 'inativo');

-- CreateEnum
CREATE TYPE "Origem" AS ENUM ('campanha', 'disparo_rapido');

-- CreateEnum
CREATE TYPE "PedidoEstado" AS ENUM ('pendente', 'cancelado', 'entregue', 'nao_entregue');

-- CreateEnum
CREATE TYPE "PedidoSubEstado" AS ENUM ('aguardando_janela', 'aguardando_cobertura', 'elegivel', 'em_lease');

-- CreateEnum
CREATE TYPE "DisparoStatus" AS ENUM ('enviando', 'concluido', 'parcial', 'falhou');

-- CreateEnum
CREATE TYPE "ReservaCooldownEstado" AS ENUM ('tentativa', 'definitiva', 'liberada');

-- CreateEnum
CREATE TYPE "CliqueTipo" AS ENUM ('produto', 'captacao');

-- CreateEnum
CREATE TYPE "ComissaoEstado" AS ENUM ('ao_vivo', 'validada', 'cancelada');

-- CreateEnum
CREATE TYPE "ReciboCobertura" AS ENUM ('normal', 'baixa');

-- CreateEnum
CREATE TYPE "ConviteCriterio" AS ENUM ('menos_cheio');

-- CreateEnum
CREATE TYPE "NotificacaoSeveridade" AS ENUM ('info', 'aviso', 'erro');

-- CreateEnum
CREATE TYPE "NotificacaoTipo" AS ENUM ('grupo_descoberto', 'chip_caiu', 'chip_deslogado', 'chip_estacionado', 'chaves_shopee_falharam', 'despacho_incerto', 'reverter_parcial', 'resolucao_indisponivel', 'quota_proxima', 'grupo_sem_chip_admin', 'template_removido', 'grupo_excluido_pendentes');

-- CreateTable
CREATE TABLE "conta" (
    "id" TEXT NOT NULL,
    "nome" TEXT NOT NULL,
    "fuso" TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    "cooldown_duracao_ms" INTEGER NOT NULL DEFAULT 43200000,
    "janela_ativa_chips" JSONB NOT NULL DEFAULT '{"hora_ini": 0, "hora_fim": 24}',
    "grupo_entrada_jid" TEXT,
    "status" "ContaStatus" NOT NULL DEFAULT 'ativa',
    "cota_diaria" INTEGER,
    "teto_conta" INTEGER,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "conta_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chip" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "telefone" TEXT,
    "estado" "EstadoCiclo" NOT NULL DEFAULT 'ativo',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "limite_diario" INTEGER NOT NULL DEFAULT 200,
    "jitter_min_ms" INTEGER NOT NULL DEFAULT 1000,
    "jitter_max_ms" INTEGER NOT NULL DEFAULT 5000,
    "aquecimento_ligado" BOOLEAN NOT NULL DEFAULT false,
    "estado_rampa" "EstadoRampa" NOT NULL DEFAULT 'aquecido',
    "rampa_inicio" TIMESTAMP(3),
    "limite_efetivo_hoje" INTEGER NOT NULL DEFAULT 200,
    "estado_sessao" "EstadoSessao" NOT NULL DEFAULT 'desconectado',
    "proxy_ref" TEXT,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chip_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chip_auth" (
    "chip_id" TEXT NOT NULL,
    "blob_cifrado" BYTEA NOT NULL,
    "key_id" TEXT NOT NULL,
    "iv" BYTEA NOT NULL,
    "tag" BYTEA NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chip_auth_pkey" PRIMARY KEY ("chip_id")
);

-- CreateTable
CREATE TABLE "chip_outbound_durable" (
    "chip_id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chip_outbound_durable_pkey" PRIMARY KEY ("chip_id","message_id")
);

-- CreateTable
CREATE TABLE "grupo" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "jid" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "membership" "GrupoMembership" NOT NULL DEFAULT 'descoberto',
    "estado" "EstadoCiclo" NOT NULL DEFAULT 'ativo',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "membros_count" INTEGER,
    "membros_count_lido_em" TIMESTAMP(3),
    "chip_preferido_id" TEXT,
    "volume_medio_dia" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "habilitado" BOOLEAN NOT NULL DEFAULT true,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "grupo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chip_grupo" (
    "chip_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "pode_enviar" BOOLEAN NOT NULL DEFAULT true,
    "is_admin" BOOLEAN NOT NULL DEFAULT false,
    "participa" BOOLEAN NOT NULL DEFAULT false,
    "falhas_membership" INTEGER NOT NULL DEFAULT 0,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chip_grupo_pkey" PRIMARY KEY ("chip_id","grupo_id")
);

-- CreateTable
CREATE TABLE "atribuicao_grupo" (
    "grupo_id" TEXT NOT NULL,
    "chip_preferido_id" TEXT,
    "chip_fallback_id" TEXT,
    "recalculado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "atribuicao_grupo_pkey" PRIMARY KEY ("grupo_id")
);

-- CreateTable
CREATE TABLE "campanha" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "nome" TEXT NOT NULL,
    "template_id" TEXT,
    "cupom_id" TEXT,
    "cupom_snapshot" JSONB,
    "fonte" "CampanhaFonte" NOT NULL DEFAULT 'grupo_entrada',
    "fonte_config" JSONB,
    "converter_afiliado" BOOLEAN NOT NULL DEFAULT false,
    "cooldown_duracao_override_ms" INTEGER,
    "janela" JSONB,
    "dias_semana" INTEGER[],
    "intervalo_ms" INTEGER,
    "preview_titulo" BOOLEAN NOT NULL DEFAULT true,
    "preview_descricao" BOOLEAN NOT NULL DEFAULT true,
    "preview_imagem" "PreviewImagem" NOT NULL DEFAULT 'original',
    "preview_cor_fundo" TEXT NOT NULL DEFAULT '#ffffff',
    "preview_modo" "PreviewModo" NOT NULL DEFAULT 'card',
    "status" "CampanhaStatus" NOT NULL DEFAULT 'rascunho',
    "estado" "EstadoCiclo" NOT NULL DEFAULT 'ativo',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campanha_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campanha_grupo" (
    "campanha_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campanha_grupo_pkey" PRIMARY KEY ("campanha_id","grupo_id")
);

-- CreateTable
CREATE TABLE "campanha_link_status" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "campanha_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "key" JSONB NOT NULL,
    "link_cru" TEXT NOT NULL,
    "produto_canonico_id" TEXT,
    "status" "LinkStatus" NOT NULL DEFAULT 'recebido',
    "motivo" TEXT,
    "grupos_esperados" INTEGER NOT NULL DEFAULT 0,
    "grupos_terminais" INTEGER NOT NULL DEFAULT 0,
    "reacao_aplicada" "ReacaoAplicada" NOT NULL DEFAULT 'ampulheta',
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "campanha_link_status_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "produto_canonico" (
    "id" TEXT NOT NULL,
    "shop_id" BIGINT NOT NULL,
    "item_id" BIGINT NOT NULL,
    "nome" TEXT,
    "preco_min" DECIMAL(12,2),
    "imagem_url" TEXT,
    "comissao_rate" DECIMAL(12,4),
    "shop_name" TEXT,
    "degradado" BOOLEAN NOT NULL DEFAULT false,
    "resolvido_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ttl" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "produto_canonico_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "produto_thumbnail" (
    "produto_canonico_id" TEXT NOT NULL,
    "jpeg_blob" BYTEA,
    "storage_ref" TEXT,
    "bytes" INTEGER,
    "dims" JSONB,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "produto_thumbnail_pkey" PRIMARY KEY ("produto_canonico_id")
);

-- CreateTable
CREATE TABLE "resolucao_cache" (
    "conta_id" TEXT NOT NULL,
    "link_cru_hash" TEXT NOT NULL,
    "produto_canonico_id" TEXT,
    "desfecho" "ResolucaoDesfecho" NOT NULL,
    "tentativas" INTEGER NOT NULL DEFAULT 0,
    "proxima_tentativa_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "resolucao_cache_pkey" PRIMARY KEY ("conta_id","link_cru_hash")
);

-- CreateTable
CREATE TABLE "chave_shopee_conta" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "app_secret_ref" TEXT NOT NULL,
    "estado" "ChaveShopeeEstado" NOT NULL DEFAULT 'sem_acesso',
    "health_check_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chave_shopee_conta_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subid_mapa" (
    "conta_id" TEXT NOT NULL,
    "subid2" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subid_mapa_pkey" PRIMARY KEY ("conta_id","subid2")
);

-- CreateTable
CREATE TABLE "link_afiliado_cache" (
    "conta_id" TEXT NOT NULL,
    "produto_canonico_id" TEXT NOT NULL,
    "campanha_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "short_link" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "link_afiliado_cache_pkey" PRIMARY KEY ("conta_id","produto_canonico_id","campanha_id","grupo_id")
);

-- CreateTable
CREATE TABLE "template" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "nome" TEXT NOT NULL,
    "corpo" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "validado" BOOLEAN NOT NULL DEFAULT false,
    "estado" "EstadoCiclo" NOT NULL DEFAULT 'ativo',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "template_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "variavel" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "estado" "EstadoCiclo" NOT NULL DEFAULT 'ativo',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "variavel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "variavel_valor" (
    "id" TEXT NOT NULL,
    "variavel_id" TEXT NOT NULL,
    "valor" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "variavel_valor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cupom" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "tipo" "CupomTipo" NOT NULL,
    "valor" DECIMAL(12,2) NOT NULL,
    "teto_desconto" DECIMAL(12,2),
    "codigo" TEXT NOT NULL,
    "shop_id_restricao" BIGINT,
    "minimo_compra" DECIMAL(12,2),
    "validade_inicio" TIMESTAMP(3),
    "validade_fim" TIMESTAMP(3),
    "status" "CupomStatus" NOT NULL DEFAULT 'ativo',
    "estado" "EstadoCiclo" NOT NULL DEFAULT 'ativo',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cupom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pedido" (
    "id_pedido" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "origem" "Origem" NOT NULL,
    "batch_id" TEXT NOT NULL,
    "rate_key" TEXT NOT NULL,
    "post" JSONB NOT NULL,
    "template_version" INTEGER,
    "politica_disparo" JSONB,
    "estado" "PedidoEstado" NOT NULL DEFAULT 'pendente',
    "sub_estado" "PedidoSubEstado",
    "disponivel_em" TIMESTAMP(3),
    "depositado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "terminal_motivo" TEXT,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pedido_pkey" PRIMARY KEY ("id_pedido")
);

-- CreateTable
CREATE TABLE "pedido_tombstone" (
    "id_pedido" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "estado_final" "PedidoEstado" NOT NULL,
    "terminalizado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pedido_tombstone_pkey" PRIMARY KEY ("id_pedido")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "id_pedido" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "entregue_a_fila" BOOLEAN NOT NULL DEFAULT false,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "disparo" (
    "disparo_id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "mensagem" TEXT NOT NULL,
    "status_agregado" "DisparoStatus" NOT NULL DEFAULT 'enviando',
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "disparo_pkey" PRIMARY KEY ("disparo_id")
);

-- CreateTable
CREATE TABLE "disparo_grupo" (
    "disparo_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,

    CONSTRAINT "disparo_grupo_pkey" PRIMARY KEY ("disparo_id","grupo_id")
);

-- CreateTable
CREATE TABLE "reserva_cooldown" (
    "conta_id" TEXT NOT NULL,
    "produto_canonico_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "ciclo_cooldown" BIGINT NOT NULL,
    "forcado_seq" TEXT NOT NULL DEFAULT '',
    "id_pedido" TEXT NOT NULL,
    "estado" "ReservaCooldownEstado" NOT NULL DEFAULT 'tentativa',
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reserva_cooldown_pkey" PRIMARY KEY ("conta_id","produto_canonico_id","grupo_id","ciclo_cooldown","forcado_seq")
);

-- CreateTable
CREATE TABLE "despacho" (
    "id_pedido" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "chip_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "send_chamado" BOOLEAN NOT NULL DEFAULT false,
    "ack_recebido" BOOLEAN NOT NULL DEFAULT false,
    "despachado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "despacho_pkey" PRIMARY KEY ("id_pedido")
);

-- CreateTable
CREATE TABLE "saldo_diario" (
    "chip_id" TEXT NOT NULL,
    "dia" DATE NOT NULL,
    "conta_id" TEXT NOT NULL,
    "consumido" INTEGER NOT NULL DEFAULT 0,
    "limite_efetivo" INTEGER NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "saldo_diario_pkey" PRIMARY KEY ("chip_id","dia")
);

-- CreateTable
CREATE TABLE "lease_raia" (
    "grupo_id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "chip_id" TEXT NOT NULL,
    "expira_em" TIMESTAMP(3) NOT NULL,
    "epoch" INTEGER NOT NULL DEFAULT 0,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lease_raia_pkey" PRIMARY KEY ("grupo_id")
);

-- CreateTable
CREATE TABLE "redirect_wrapper" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "destino" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "redirect_wrapper_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clique_evento" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "tipo" "CliqueTipo" NOT NULL,

    CONSTRAINT "clique_evento_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "comissao" (
    "conversion_id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "campanha_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "receita_ao_vivo" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "receita_validada" DECIMAL(12,2),
    "estado" "ComissaoEstado" NOT NULL DEFAULT 'ao_vivo',
    "janela_em" TIMESTAMP(3) NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "comissao_pkey" PRIMARY KEY ("conversion_id")
);

-- CreateTable
CREATE TABLE "comissao_fora_plataforma" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "janela_inicio" TIMESTAMP(3) NOT NULL,
    "janela_fim" TIMESTAMP(3) NOT NULL,
    "total_validated_report" DECIMAL(12,2) NOT NULL,
    "atribuido_nossas" DECIMAL(12,2) NOT NULL,
    "resto_fora" DECIMAL(12,2) NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "comissao_fora_plataforma_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recibo_leitura" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "user_lid" TEXT NOT NULL,
    "delivered_at" TIMESTAMP(3),
    "read_at" TIMESTAMP(3),
    "cobertura" "ReciboCobertura" NOT NULL DEFAULT 'normal',
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recibo_leitura_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "convite_link" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "nome" TEXT NOT NULL,
    "criterio" "ConviteCriterio" NOT NULL DEFAULT 'menos_cheio',
    "origem_label" TEXT,
    "estado" "EstadoCiclo" NOT NULL DEFAULT 'ativo',
    "desabilitado_em" TIMESTAMP(3),
    "arquivado_em" TIMESTAMP(3),
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "convite_link_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "convite_link_grupo" (
    "convite_link_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "espaco_estimado" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "convite_link_grupo_pkey" PRIMARY KEY ("convite_link_id","grupo_id")
);

-- CreateTable
CREATE TABLE "grupo_invite_cache" (
    "grupo_id" TEXT NOT NULL,
    "invite_code" TEXT NOT NULL,
    "lido_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "valido" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "grupo_invite_cache_pkey" PRIMARY KEY ("grupo_id")
);

-- CreateTable
CREATE TABLE "convite_clique_evento" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "convite_link_id" TEXT NOT NULL,
    "origem_label" TEXT,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "roteado_para_grupo_id" TEXT,
    "sem_grupo_elegivel" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "convite_clique_evento_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notificacao" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "tipo" "NotificacaoTipo" NOT NULL,
    "severidade" "NotificacaoSeveridade" NOT NULL DEFAULT 'info',
    "titulo" TEXT NOT NULL,
    "corpo" TEXT NOT NULL,
    "payload" JSONB,
    "dedup_key" TEXT,
    "lida" BOOLEAN NOT NULL DEFAULT false,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notificacao_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acao_forcar" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "campanha_id" TEXT NOT NULL,
    "link_cru" TEXT NOT NULL,
    "produto_canonico_id" TEXT NOT NULL,
    "grupo_id" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "forcado_seq" TEXT NOT NULL,
    "quem" TEXT NOT NULL,
    "quando" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "acao_forcar_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lote_reverter" (
    "id" TEXT NOT NULL,
    "conta_id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "relatorio" JSONB NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lote_reverter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ingestao_dedup" (
    "conta_id" TEXT NOT NULL,
    "grupo_entrada_jid" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "vencedor_key" JSONB NOT NULL,
    "entregue_campanha" BOOLEAN NOT NULL DEFAULT false,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ingestao_dedup_pkey" PRIMARY KEY ("conta_id","grupo_entrada_jid","message_id")
);

-- CreateIndex
CREATE INDEX "chip_conta_id_estado_idx" ON "chip"("conta_id", "estado");

-- CreateIndex
CREATE INDEX "chip_conta_id_estado_sessao_idx" ON "chip"("conta_id", "estado_sessao");

-- CreateIndex
CREATE INDEX "chip_outbound_durable_conta_id_message_id_idx" ON "chip_outbound_durable"("conta_id", "message_id");

-- CreateIndex
CREATE INDEX "grupo_conta_id_estado_idx" ON "grupo"("conta_id", "estado");

-- CreateIndex
CREATE INDEX "grupo_conta_id_membership_idx" ON "grupo"("conta_id", "membership");

-- CreateIndex
CREATE INDEX "grupo_conta_id_chip_preferido_id_idx" ON "grupo"("conta_id", "chip_preferido_id");

-- CreateIndex
CREATE UNIQUE INDEX "grupo_conta_id_jid_key" ON "grupo"("conta_id", "jid");

-- CreateIndex
CREATE INDEX "chip_grupo_conta_id_idx" ON "chip_grupo"("conta_id");

-- CreateIndex
CREATE INDEX "chip_grupo_grupo_id_idx" ON "chip_grupo"("grupo_id");

-- CreateIndex
CREATE INDEX "campanha_conta_id_status_idx" ON "campanha"("conta_id", "status");

-- CreateIndex
CREATE INDEX "campanha_conta_id_estado_idx" ON "campanha"("conta_id", "estado");

-- CreateIndex
CREATE INDEX "campanha_grupo_grupo_id_idx" ON "campanha_grupo"("grupo_id");

-- CreateIndex
CREATE INDEX "campanha_link_status_conta_id_campanha_id_idx" ON "campanha_link_status"("conta_id", "campanha_id");

-- CreateIndex
CREATE INDEX "campanha_link_status_campanha_id_message_id_idx" ON "campanha_link_status"("campanha_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "produto_canonico_shop_id_item_id_key" ON "produto_canonico"("shop_id", "item_id");

-- CreateIndex
CREATE INDEX "chave_shopee_conta_conta_id_idx" ON "chave_shopee_conta"("conta_id");

-- CreateIndex
CREATE INDEX "subid_mapa_grupo_id_idx" ON "subid_mapa"("grupo_id");

-- CreateIndex
CREATE INDEX "template_conta_id_estado_idx" ON "template"("conta_id", "estado");

-- CreateIndex
CREATE UNIQUE INDEX "variavel_conta_id_slug_key" ON "variavel"("conta_id", "slug");

-- CreateIndex
CREATE INDEX "variavel_valor_variavel_id_idx" ON "variavel_valor"("variavel_id");

-- CreateIndex
CREATE INDEX "cupom_conta_id_estado_idx" ON "cupom"("conta_id", "estado");

-- CreateIndex
CREATE INDEX "pedido_grupo_id_depositado_em_idx" ON "pedido"("grupo_id", "depositado_em");

-- CreateIndex
CREATE INDEX "pedido_rate_key_disponivel_em_idx" ON "pedido"("rate_key", "disponivel_em");

-- CreateIndex
CREATE INDEX "pedido_batch_id_idx" ON "pedido"("batch_id");

-- CreateIndex
CREATE INDEX "pedido_conta_id_estado_idx" ON "pedido"("conta_id", "estado");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_id_pedido_key" ON "outbox"("id_pedido");

-- CreateIndex
CREATE INDEX "outbox_conta_id_entregue_a_fila_idx" ON "outbox"("conta_id", "entregue_a_fila");

-- CreateIndex
CREATE INDEX "disparo_conta_id_idx" ON "disparo"("conta_id");

-- CreateIndex
CREATE INDEX "disparo_grupo_grupo_id_idx" ON "disparo_grupo"("grupo_id");

-- CreateIndex
CREATE INDEX "reserva_cooldown_id_pedido_idx" ON "reserva_cooldown"("id_pedido");

-- CreateIndex
CREATE INDEX "despacho_chip_id_idx" ON "despacho"("chip_id");

-- CreateIndex
CREATE INDEX "despacho_batch_id_idx" ON "despacho"("batch_id");

-- CreateIndex
CREATE INDEX "despacho_message_id_idx" ON "despacho"("message_id");

-- CreateIndex
CREATE INDEX "saldo_diario_conta_id_dia_idx" ON "saldo_diario"("conta_id", "dia");

-- CreateIndex
CREATE INDEX "lease_raia_conta_id_expira_em_idx" ON "lease_raia"("conta_id", "expira_em");

-- CreateIndex
CREATE INDEX "redirect_wrapper_conta_id_idx" ON "redirect_wrapper"("conta_id");

-- CreateIndex
CREATE UNIQUE INDEX "redirect_wrapper_batch_id_grupo_id_key" ON "redirect_wrapper"("batch_id", "grupo_id");

-- CreateIndex
CREATE INDEX "clique_evento_batch_id_grupo_id_idx" ON "clique_evento"("batch_id", "grupo_id");

-- CreateIndex
CREATE INDEX "clique_evento_conta_id_ts_idx" ON "clique_evento"("conta_id", "ts");

-- CreateIndex
CREATE INDEX "comissao_conta_id_campanha_id_idx" ON "comissao"("conta_id", "campanha_id");

-- CreateIndex
CREATE INDEX "comissao_conta_id_grupo_id_idx" ON "comissao"("conta_id", "grupo_id");

-- CreateIndex
CREATE INDEX "comissao_fora_plataforma_conta_id_idx" ON "comissao_fora_plataforma"("conta_id");

-- CreateIndex
CREATE INDEX "recibo_leitura_conta_id_message_id_idx" ON "recibo_leitura"("conta_id", "message_id");

-- CreateIndex
CREATE INDEX "convite_link_conta_id_estado_idx" ON "convite_link"("conta_id", "estado");

-- CreateIndex
CREATE INDEX "convite_link_grupo_grupo_id_idx" ON "convite_link_grupo"("grupo_id");

-- CreateIndex
CREATE INDEX "convite_clique_evento_convite_link_id_ts_idx" ON "convite_clique_evento"("convite_link_id", "ts");

-- CreateIndex
CREATE INDEX "convite_clique_evento_conta_id_ts_idx" ON "convite_clique_evento"("conta_id", "ts");

-- CreateIndex
CREATE INDEX "notificacao_conta_id_lida_criado_em_idx" ON "notificacao"("conta_id", "lida", "criado_em");

-- CreateIndex
CREATE UNIQUE INDEX "notificacao_conta_id_dedup_key_key" ON "notificacao"("conta_id", "dedup_key");

-- CreateIndex
CREATE INDEX "acao_forcar_conta_id_campanha_id_idx" ON "acao_forcar"("conta_id", "campanha_id");

-- CreateIndex
CREATE UNIQUE INDEX "acao_forcar_conta_id_idempotency_key_key" ON "acao_forcar"("conta_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "lote_reverter_conta_id_batch_id_key" ON "lote_reverter"("conta_id", "batch_id");

-- AddForeignKey
ALTER TABLE "chip" ADD CONSTRAINT "chip_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_auth" ADD CONSTRAINT "chip_auth_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_outbound_durable" ADD CONSTRAINT "chip_outbound_durable_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_outbound_durable" ADD CONSTRAINT "chip_outbound_durable_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grupo" ADD CONSTRAINT "grupo_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grupo" ADD CONSTRAINT "grupo_chip_preferido_id_fkey" FOREIGN KEY ("chip_preferido_id") REFERENCES "chip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_grupo" ADD CONSTRAINT "chip_grupo_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_grupo" ADD CONSTRAINT "chip_grupo_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chip_grupo" ADD CONSTRAINT "chip_grupo_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "atribuicao_grupo" ADD CONSTRAINT "atribuicao_grupo_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha" ADD CONSTRAINT "campanha_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha" ADD CONSTRAINT "campanha_template_id_fkey" FOREIGN KEY ("template_id") REFERENCES "template"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha" ADD CONSTRAINT "campanha_cupom_id_fkey" FOREIGN KEY ("cupom_id") REFERENCES "cupom"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha_grupo" ADD CONSTRAINT "campanha_grupo_campanha_id_fkey" FOREIGN KEY ("campanha_id") REFERENCES "campanha"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha_grupo" ADD CONSTRAINT "campanha_grupo_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha_link_status" ADD CONSTRAINT "campanha_link_status_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha_link_status" ADD CONSTRAINT "campanha_link_status_campanha_id_fkey" FOREIGN KEY ("campanha_id") REFERENCES "campanha"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campanha_link_status" ADD CONSTRAINT "campanha_link_status_produto_canonico_id_fkey" FOREIGN KEY ("produto_canonico_id") REFERENCES "produto_canonico"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "produto_thumbnail" ADD CONSTRAINT "produto_thumbnail_produto_canonico_id_fkey" FOREIGN KEY ("produto_canonico_id") REFERENCES "produto_canonico"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resolucao_cache" ADD CONSTRAINT "resolucao_cache_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resolucao_cache" ADD CONSTRAINT "resolucao_cache_produto_canonico_id_fkey" FOREIGN KEY ("produto_canonico_id") REFERENCES "produto_canonico"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chave_shopee_conta" ADD CONSTRAINT "chave_shopee_conta_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_mapa" ADD CONSTRAINT "subid_mapa_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subid_mapa" ADD CONSTRAINT "subid_mapa_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "link_afiliado_cache" ADD CONSTRAINT "link_afiliado_cache_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "link_afiliado_cache" ADD CONSTRAINT "link_afiliado_cache_produto_canonico_id_fkey" FOREIGN KEY ("produto_canonico_id") REFERENCES "produto_canonico"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "link_afiliado_cache" ADD CONSTRAINT "link_afiliado_cache_campanha_id_fkey" FOREIGN KEY ("campanha_id") REFERENCES "campanha"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "link_afiliado_cache" ADD CONSTRAINT "link_afiliado_cache_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "template" ADD CONSTRAINT "template_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variavel" ADD CONSTRAINT "variavel_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "variavel_valor" ADD CONSTRAINT "variavel_valor_variavel_id_fkey" FOREIGN KEY ("variavel_id") REFERENCES "variavel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cupom" ADD CONSTRAINT "cupom_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pedido" ADD CONSTRAINT "pedido_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pedido" ADD CONSTRAINT "pedido_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pedido_tombstone" ADD CONSTRAINT "pedido_tombstone_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_id_pedido_fkey" FOREIGN KEY ("id_pedido") REFERENCES "pedido"("id_pedido") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disparo" ADD CONSTRAINT "disparo_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disparo_grupo" ADD CONSTRAINT "disparo_grupo_disparo_id_fkey" FOREIGN KEY ("disparo_id") REFERENCES "disparo"("disparo_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "disparo_grupo" ADD CONSTRAINT "disparo_grupo_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reserva_cooldown" ADD CONSTRAINT "reserva_cooldown_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reserva_cooldown" ADD CONSTRAINT "reserva_cooldown_produto_canonico_id_fkey" FOREIGN KEY ("produto_canonico_id") REFERENCES "produto_canonico"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reserva_cooldown" ADD CONSTRAINT "reserva_cooldown_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "despacho" ADD CONSTRAINT "despacho_id_pedido_fkey" FOREIGN KEY ("id_pedido") REFERENCES "pedido"("id_pedido") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "despacho" ADD CONSTRAINT "despacho_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "despacho" ADD CONSTRAINT "despacho_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "saldo_diario" ADD CONSTRAINT "saldo_diario_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "saldo_diario" ADD CONSTRAINT "saldo_diario_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lease_raia" ADD CONSTRAINT "lease_raia_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lease_raia" ADD CONSTRAINT "lease_raia_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lease_raia" ADD CONSTRAINT "lease_raia_chip_id_fkey" FOREIGN KEY ("chip_id") REFERENCES "chip"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "redirect_wrapper" ADD CONSTRAINT "redirect_wrapper_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "redirect_wrapper" ADD CONSTRAINT "redirect_wrapper_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clique_evento" ADD CONSTRAINT "clique_evento_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clique_evento" ADD CONSTRAINT "clique_evento_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "comissao" ADD CONSTRAINT "comissao_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "comissao_fora_plataforma" ADD CONSTRAINT "comissao_fora_plataforma_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recibo_leitura" ADD CONSTRAINT "recibo_leitura_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "convite_link" ADD CONSTRAINT "convite_link_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "convite_link_grupo" ADD CONSTRAINT "convite_link_grupo_convite_link_id_fkey" FOREIGN KEY ("convite_link_id") REFERENCES "convite_link"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "convite_link_grupo" ADD CONSTRAINT "convite_link_grupo_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grupo_invite_cache" ADD CONSTRAINT "grupo_invite_cache_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "convite_clique_evento" ADD CONSTRAINT "convite_clique_evento_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "convite_clique_evento" ADD CONSTRAINT "convite_clique_evento_convite_link_id_fkey" FOREIGN KEY ("convite_link_id") REFERENCES "convite_link"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notificacao" ADD CONSTRAINT "notificacao_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acao_forcar" ADD CONSTRAINT "acao_forcar_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acao_forcar" ADD CONSTRAINT "acao_forcar_campanha_id_fkey" FOREIGN KEY ("campanha_id") REFERENCES "campanha"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acao_forcar" ADD CONSTRAINT "acao_forcar_produto_canonico_id_fkey" FOREIGN KEY ("produto_canonico_id") REFERENCES "produto_canonico"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acao_forcar" ADD CONSTRAINT "acao_forcar_grupo_id_fkey" FOREIGN KEY ("grupo_id") REFERENCES "grupo"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lote_reverter" ADD CONSTRAINT "lote_reverter_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestao_dedup" ADD CONSTRAINT "ingestao_dedup_conta_id_fkey" FOREIGN KEY ("conta_id") REFERENCES "conta"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
