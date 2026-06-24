# DATA MODEL — divulga (Postgres)

Esquema de persistência derivado dos 12 docs. Convenções: PK `id` (uuid v7) salvo dito; `conta_id` (FK, NOT NULL) em TODA tabela de domínio — é o eixo multi-tenant (RLS por `conta_id`); `criado_em`/`atualizado_em` (timestamptz) em todas. Estados via enum Postgres. "Durável" = tabela; "efêmero" = Redis/memória (marcado). Chaves de idempotência sublinhadas no texto.

Notação de tipo: `text`, `int`, `bigint`, `numeric(12,2)`, `bool`, `jsonb`, `timestamptz`, `tstzrange`.

═══════════════════════════════════════════
## 0. CONTA (tenant) — raiz
═══════════════════════════════════════════
**conta**
- `id` uuid PK
- `nome` text
- `fuso` text (IANA, ex. "America/Sao_Paulo") — define reset diário e janelas
- `cooldown_duracao_default` interval (config por conta; override por campanha/produto)
- `janela_ativa_chips` tstzrange-recorrente / jsonb {hora_ini, hora_fim} — horas/dia em que chips operam (default 24h); base do piso de cadência
- `grupo_entrada_jid` text? — o grupo de entrada escutado pela ingestão (pode haver mais de um → ver nota)
- `status` enum{ativa, suspensa}
- Single-workspace agora (sem auth), mas a coluna atravessa tudo para multi-tenancy futuro.

Notas: o app abre pronto (sem login/onboarding/billing). "Cota/dia por conta" e "teto por conta" da chave central são limites operacionais → guardados aqui ou em `conta_quota` (ver §13).

═══════════════════════════════════════════
## 1. CHIP / NÚMERO (orquestracao-chips + integracao-zap)
═══════════════════════════════════════════
**chip** (= número = 1 socket)
- `id` uuid PK · `conta_id`
- `label` text
- `telefone` text? (preenchido no `onOpen(phone)`; null antes de parear)
- `habilitado` bool (ativar/desativar — desativado não recebe envios; **CRUD lifecycle**)
- `limite_diario` int (ex. 200)
- `jitter_min_ms` int · `jitter_max_ms` int (ex. 1000–5000)
- `aquecimento_ligado` bool
- `estado_rampa` enum{aquecendo, aquecido}
- `rampa_inicio` timestamptz? · `limite_efetivo_hoje` int (teto vigente; reduzido durante aquecimento; recomputado na rampa e no reset)
- `estado_sessao` enum{desconectado, qr_pendente, aberto, deslogado, estacionado} (de onQr/onOpen/onLoggedOut; "estacionado" = teto de reconexões estourado)
- `proxy_ref` text? (Direção, não implementado — handle do proxy por sessão)
- `excluido_em` timestamptz? (soft-delete; excluir um chip → libera grupos atribuídos a ele, ver lifecycle)
- Índices: `(conta_id, habilitado)`, `(conta_id, estado_sessao)`
- **Lifecycle:** criar (conecta QR) → aquecendo|aquecido → habilitar/desabilitar (não recebe envios; grupos re-atribuídos por failover) → deslogado (cred descartada, pede QR) → excluir (solta leases, re-atribui grupos, pedidos não-despachados fazem failover; despachados ficam presos ao registro). Desabilitar/excluir disparam evento de invalidação de atribuição.

**chip_auth** (blob de sessão Baileys — durável, cifrado)
- `chip_id` uuid PK/FK (1:1)
- `blob_cifrado` bytea (AES-256-GCM do `{creds, keys}` serializado com BufferJSON)
- `key_id` text (rotação de chave sem perder secret antigo)
- `iv` / `tag` bytea
- Acesso só por `loadAuth`/`saveAuth`; descarte serializado com último write no `onLoggedOut` (nenhum saveAuth em voo regrava após terminal).

**chip_outbound_durable** (echo-guard durável — `sent` por messageId)
- `chip_id` · `message_id` text · `criado_em`
- PK `(chip_id, message_id)` ou `(conta_id, message_id)`
- Gateia inbound `fromMe` ANTES da redução da ingestão; sobrevive a restart (o TtlSet `sent` em memória é só atalho). TTL > latência máxima de echo-inbound (limpeza por job).
- **Requisito antes de produção** (Direção integracao-zap §90).

Efêmero (Redis/memória, NÃO tabela): `TtlSet sent` (~latência echo), `TtlSet seen` por socket (~10min dedup por-conexão), versão WA-Web pinada (constante+cache de processo).

═══════════════════════════════════════════
## 2. GRUPO (entidade persistente — decisão de impl)
═══════════════════════════════════════════
**grupo** (era só JID; vira entidade com ciclo de vida)
- `id` uuid PK · `conta_id`
- `jid` text (`@g.us`) — UNIQUE `(conta_id, jid)`
- `subject` text (nome, do discovery; snapshot)
- `estado` enum{descoberto, ativo, saiu, cheio, curado, inelegivel}
  - descoberto = visto no discovery, ainda não curado
  - ativo/curado = habilitado para envio
  - saiu = membership apodreceu/confirmada perda
  - cheio = limite de membros WhatsApp (relevante p/ roteador de convite)
- `membros_count` int? (cache p/ roteador; TTL) · `membros_count_lido_em` timestamptz?
- `chip_preferido_id` uuid? FK chip (atribuição = preferência, não trava)
- `volume_medio_dia` numeric (carga p/ atribuição least-loaded)
- `habilitado` bool · `excluido_em` timestamptz?
- Índices: `(conta_id, estado)`, `(conta_id, chip_preferido_id)`
- **Reconciliação com discovery:** `onGroups{jid,subject}` no `open` faz upsert (insere descoberto / atualiza subject). Re-curadoria contínua por evento é gap explícito (integracao-zap §50): membership só muda por re-leitura no próximo open ou por erro de send.
- **Lifecycle:** descoberto → (curadoria do usuário) curado/ativo → cheio/saiu/inelegivel → excluir. Mudança de cobertura/atribuição emite evento de invalidação (nunca encurta lease ativo).

**chip_grupo** (curadoria N:N — "este chip pode enviar a este grupo")
- `chip_id` · `grupo_id` · `conta_id`
- `pode_enviar` bool (curadoria do usuário por chip)
- `is_admin` bool (p/ roteador de convite — só chip admin lê invite code / metadata)
- `participa` bool (snapshot de membership; do discovery)
- `falhas_membership` int (contador — não invalida na 1ª falha; N falhas ou revalidação via groupMetadata confirma perda)
- PK `(chip_id, grupo_id)`
- Esta é a aresta do grafo "chip ↔ grupos que participa" que a atribuição (guloso least-loaded) percorre.

**atribuicao_grupo** (estado de atribuição — pode ser coluna em grupo ou tabela própria p/ histórico)
- `grupo_id` · `chip_preferido_id` · `chip_fallback_id?` · `recalculado_em`
- Recalcula só em mudanças duráveis (chip entra/sai/bane, membership, volume) com debounce; incremental/estável (mantém máximo das atribuições atuais).

═══════════════════════════════════════════
## 3. CAMPANHA (campanha.md)
═══════════════════════════════════════════
**campanha**
- `id` uuid PK (= `batch_id`/`campanha_id` quando origem=campanha) · `conta_id`
- `nome` text
- `template_id` FK template
- `cupom_id` FK cupom? (ou cupom ad-hoc inline → snapshot em jsonb)
- `fonte` enum{grupo_entrada, colagem} + config jsonb
- `converter_afiliado` bool (decisão por conta/campanha; usa chaves da conta)
- `cooldown_duracao_override` interval?
- **Política de agendamento** (viaja no pedido): `janela` jsonb {hora_ini, hora_fim}, `dias_semana` int[], `intervalo` interval (entre disparos por grupo)
- **Preview config** (montagem): `preview_titulo` bool, `preview_descricao` bool, `preview_imagem` enum{original, paisagem}, `preview_cor_fundo` text(#rrggbb) — defaults: on/on/original/#ffffff
- `preview_modo` enum{card, midia}
- `status` enum{rascunho, ativa, pausada, arquivada}
  - **pausada automaticamente** quando chaves da conta falham (sinal de chaves) → notifica "reconecte suas chaves"
- `grupos_alvo` → tabela N:N **campanha_grupo** (`campanha_id`,`grupo_id`)
- `excluido_em` timestamptz?
- **Lifecycle:** rascunho → ativa → pausada (manual ou por falha de chaves) → arquivada/excluir. Pausar não cancela pedidos em voo (eles seguem); excluir → cancela pendentes via cancel por batch_id (controles).

**campanha_link_status** (status da divulgação por link de entrada — log + reação)
- `id` · `conta_id` · `campanha_id`
- `message_id` text (do onInbound — mensagem do grupo de entrada) · `key` jsonb (p/ aplicar react)
- `link_cru` text · `produto_canonico_id` FK?
- `status` enum{recebido⌛, nao_disparou❌, concluido✅, parcial⚠️, em_andamento}
- `motivo` text? (p/ ❌/⚠️: sem link, não-é-produto, cooldown, resolução indisponível, grupo descoberto, falha)
- `grupos_esperados` int · `grupos_terminais` int (quórum — fecha ✅/⚠️ só quando todos atingem terminal)
- `reacao_aplicada` enum (monotônica ⌛→final; um writer = vencedor da dedup)
- Apura agregando feedback terminal da fila de todos os pedidos do fan-out daquele link.

═══════════════════════════════════════════
## 4. PRODUTO + RESOLUÇÃO + CACHE (integracao-shopee)
═══════════════════════════════════════════
**produto_canonico** (cache compartilhado ENTRE contas — sem conta_id)
- `id` uuid PK
- `shop_id` bigint · `item_id` bigint — UNIQUE `(shop_id, item_id)` (par canônico)
- `nome` text? · `preco_min` numeric? · `imagem_url` text? · `comissao_rate` numeric? · `shop_name` text?
- `degradado` bool (item fora do programa → card genérico)
- `resolvido_em` timestamptz · `ttl`
- Cache 1× por produto (dado+imagem); corta maioria das chamadas à chave central.

**produto_thumbnail** (imagem segura normalizada — cache 1× por produto)
- `produto_canonico_id` PK/FK · `jpeg_blob` bytea ou `storage_ref` · `bytes` int · `dims` jsonb
- <600KB, ≥300px, ≤4:1; re-encode JPEG anti-SSRF.

**resolucao_cache** (cache por conta × produto — não re-resolver o mesmo)
- `conta_id` · `link_cru_hash` text · `produto_canonico_id` FK · `desfecho` enum{resolvido, invalido_definitivo, falha_transitoria}
- `tentativas` int · `proxima_tentativa_em` timestamptz (backoff até teto; transitória esgotada → invalido_definitivo observável)
- PK `(conta_id, link_cru_hash)`

═══════════════════════════════════════════
## 5. CHAVES SHOPEE DA CONTA (integracao-shopee)
═══════════════════════════════════════════
**chave_shopee_conta** (segredo cifrado — envelope encryption KMS/Vault, NUNCA só RLS)
- `id` · `conta_id` (1:1 ou poucas)
- `app_id` text
- `app_secret_ref` text (handle do KMS — NUNCA o valor; decifrado só no worker de assinatura em memória; proibido logar Payload+Secret juntos)
- `estado` enum{ativa, invalida, revogada, sem_acesso}
  - sem_acesso desde sempre (10035) = caminho default link genérico, sem pausa
  - era ativa → invalida/sem_acesso = pausa+notifica
- `health_check_em` timestamptz (ao conectar + periódico)
- Chave central é config de plataforma (env/KMS), NÃO tabela por conta — ponto único, separação física (não gera link).

**subid_mapa** (subId → grupo, append-only por conta)
- `conta_id` · `subid2` text (namespaced, alfanum sem `-`/`_`, ≤50) · `grupo_id`
- PK `(conta_id, subid2)`; append-only: subId2 nunca reusado p/ outro grupo (relatórios atrasados até 90d resolvem ao grupo original)
- (`subid1` = campanha, derivável da campanha)

**link_afiliado_cache** (get-or-create atômico por (conta, produto, campanha, grupo))
- `conta_id` · `produto_canonico_id` · `campanha_id` · `grupo_id` · `short_link` text · `criado_em`
- PK `(conta_id, produto_canonico_id, campanha_id, grupo_id)` — subId1=campanha e subId2=grupo baked-in; evita gerar 2× em corrida e devolver link de outra campanha.

═══════════════════════════════════════════
## 6. TEMPLATE / VARIÁVEIS / CUPOM (montagem-do-post) — bibliotecas por-tenant
═══════════════════════════════════════════
**template**
- `id` · `conta_id` · `nome` · `corpo` text (com tags `$slug` + blocos `{{tag}}`/`{{^tag}}`)
- `version` int (versionado; `template_version` viaja no post)
- `validado` bool (bloco balanceado verificado na edição — só válido grava)
- `habilitado` bool · `excluido_em` timestamptz?
- Versionar = nova linha ou coluna version incrementada (rastrear o que foi enviado).

**variavel** (textos alternados)
- `id` · `conta_id` · `slug` text (ex. `$saudacao`) · UNIQUE `(conta_id, slug)`
- `habilitado` bool · `excluido_em`

**variavel_valor**
- `id` · `variavel_id` · `valor` text — um é sorteado por post (sorteio na render única do pedido; replay reusa)
- lista vazia → resolve vazio (sorteio nunca falha)

**cupom** (biblioteca manual por-tenant — Shopee não tem endpoint de cupom)
- `id` · `conta_id`
- `tipo` enum{fixo_reais, percentual}
- `valor` numeric
- `teto_desconto` numeric? (obrigatório no %)
- `codigo` text
- `shop_id_restricao` bigint? (restrição de loja)
- `minimo_compra` numeric?
- `validade` tstzrange (início/fim)
- `status` enum{ativo, inativo} · `habilitado` bool · `excluido_em`
- Casa shopId × produto, preço × mínimo, validade antes de aplicar; cupom morto (fixo≥preço, desconto efetivo zero) não entra.

═══════════════════════════════════════════
## 7. PEDIDO + FILA (fila-de-envios + arquitetura — envelope canônico)
═══════════════════════════════════════════
**pedido** (envelope producer→fila — DURÁVEL, idempotente por id_pedido)
- `id_pedido` text PK — **DETERMINÍSTICO**, gerado pelo producer:
  - campanha: `hash(conta × origem=campanha × produto_canonico × grupo × ciclo_cooldown)`
  - disparo rápido: `hash(conta × rota=rapido × disparo_id × grupo)`
  - forçado: + discriminador `forçado_seq` (derivado da idempotency-key do Forçar)
  - origem no domínio do hash garante que ids de campanha e disparo NUNCA colidem
- `conta_id` · `grupo_id`
- `origem` enum{campanha, disparo_rapido} — **metadado OPACO** (fila/chips não ramificam; só roteia feedback terminal)
- `batch_id` text (= campanha_id OU disparo_id)
- `rate_key` text — campanha: = grupo; disparo: chave própria disjunta intervalo 0
- `post` jsonb — envelope tipado `{tipo: card|midia, texto, midia?, prévia?}` (renderizado 1× pela montagem; replay reusa)
- `template_version` int?
- `politica_disparo` jsonb? — {janela, dias, intervalo}; ausente = passagem-livre (disparo rápido)
- `estado` enum{pendente, cancelado, entregue, nao_entregue}
  - `pendente` = guarda-chuva: aguardando_janela | aguardando_cobertura | elegivel_visivel (sub-estado em coluna `sub_estado` ou derivado)
  - `cancelado` → terminal `nao_entregue`
- `sub_estado` enum{aguardando_janela, aguardando_cobertura, elegivel, em_lease}?
- `disponivel_em` timestamptz (gating — quando vira elegível; janela+intervalo por rate_key)
- `depositado_em` timestamptz (ordem FIFO entre elegíveis da raia)
- `terminal_motivo` text? (nack: falha definitiva; cancelado; etc.)
- Índices: raia FIFO `(grupo_id, depositado_em) WHERE estado=pendente AND sub_estado=elegivel`; `(rate_key, disponivel_em)`; `(batch_id)`; `(conta_id, estado)`
- **Idempotência:** depósito = upsert por id_pedido (replay outbox no-op). Cancelamento = compare-and-set só em pendente.

**pedido_tombstone** (DURÁVEL — sobrevive ao terminal)
- `id_pedido` PK · `conta_id` · `estado_final` · `terminalizado_em`
- Replay do relay com id terminalizado = no-op; não ressuscita pedido cancelado/entregue. (Pode ser a própria linha de pedido mantida após terminal — tombstone = registro de idempotência durável.)

**Direção:** comprar substrato = BullMQ/Redis (atraso até janela, rate-limit por intervalo, lease/visibility-timeout). MAS o tombstone, o registro de despacho e a reserva de cooldown precisam ser DURÁVEIS em Postgres (não só Redis). Lease/visibility é efêmero (Redis); a verdade terminal e idempotência são Postgres.

**outbox** (crash-safe producer → fila; relay at-least-once)
- `id` · `conta_id` · `id_pedido` · `payload` jsonb · `entregue_a_fila` bool · `criado_em`
- Reserva + pedido + entrega à fila na MESMA transação (campanha); disparo rápido grava na outbox junto com disparo_id. Relay drena → fila; id determinística cobre replay.

═══════════════════════════════════════════
## 8. DISPARO RÁPIDO (disparo-rapido.md)
═══════════════════════════════════════════
**disparo** (= batch_id quando origem=disparo_rapido)
- `disparo_id` text PK — gerado no CLIENTE antes do 1º POST (idempotency-key estável; retry de rede reusa; reenvio deliberado = novo)
- `conta_id`
- `mensagem` text (crua — não passa pela montagem; vira o `post`)
- `grupos` → N:N **disparo_grupo** (`disparo_id`, `grupo_id`)
- `status_agregado` enum{enviando, concluido✅, parcial⚠️, falhou❌} (agrega pedidos por batch_id=disparo_id)
- `criado_em`
- Validação no submit: mensagem não-vazia + ≥1 grupo (senão nem gera disparo_id).
- Status na web (não há reação no grupo): por grupo binário ✅/❌; "enviando N/M".

═══════════════════════════════════════════
## 9. COOLDOWN (campanha.md — estado de CONTA, não da campanha)
═══════════════════════════════════════════
**reserva_cooldown** (DURÁVEL — atômica, INSERT ON CONFLICT DO NOTHING)
- `conta_id` · `produto_canonico_id` · `grupo_id` · `ciclo_cooldown` bigint (= floor(agora/duração))
- `forcado_seq` text DEFAULT '' (discriminador de força — pedido forçado grava reserva própria que convive sem colidir)
- PK `(conta_id, produto_canonico_id, grupo_id, ciclo_cooldown, forcado_seq)`
- `id_pedido` text (pedido que detém a reserva)
- `estado` enum{tentativa, definitiva, liberada}
  - nasce **tentativa** (no fan-out)
  - → **definitiva** no feedback entregue (ou despacho_incerto pós-envio — aposta conservadora anti-duplicata)
  - → **liberada** só se pedido cancelado ou falha definitiva
  - número cai ANTES de enviar → pedido reabre failover, reserva fica **de pé** (não órfã)
  - grupo descoberto → reserva-tentativa fica de pé indefinidamente; resolve em cobertura (envia→confirma) ou cancelamento (libera). SEM TTL.
- **Época/ciclo:** mesma época → mesmo id_pedido (não reenvia dentro do cooldown); época seguinte → id distinto (reenvia). Duração: conta default, override campanha/produto.

═══════════════════════════════════════════
## 10. DESPACHO + SALDO (orquestracao-chips.md — registro DONO do mapa)
═══════════════════════════════════════════
**despacho** (registro de despacho — DURÁVEL, commit antes do envio; mapa id_pedido↔messageId↔batch_id)
- `id_pedido` text PK/FK (idempotente por id_pedido)
- `conta_id` · `chip_id` (o NÚMERO que despachou — pedido fica PRESO a ele)
- `message_id` text — **derivado deterministicamente do id_pedido** (retentativa reusa → WhatsApp deduplica)
- `batch_id` text (exposto a controles p/ revoke e a métricas p/ atribuição)
- `send_chamado` bool — marcado LOGO ANTES de invocar transporte; separa pré-envio de pós-envio no reaper:
  - pré (send_chamado=false) + número morto → estorna débito, limpa despacho, pedido reabre failover, reserva de pé
  - pós (send_chamado=true) + número morto → despacho_incerto: reaper fecha **entregue**, sinaliza usuário, NUNCA reenvia por outro número
- `ack_recebido` bool · `despachado_em` timestamptz
- Índices: `(chip_id)`, `(batch_id)`, `(message_id)`
- Despacho + débito de saldo = ATÔMICOS na mesma transação. Mapa dono: controles consulta p/ revoke (por messageId), métricas p/ atribuição.

**saldo_diario** (estado dos chips — fonte ÚNICA do limite)
- `chip_id` · `dia` date (no fuso da conta) · `conta_id`
- `consumido` int (cada despacho debita 1; atômico — falha se saldo zero; idempotente por id_pedido)
- `limite_efetivo` int (do dia — reduzido no aquecimento)
- PK `(chip_id, dia)`
- Reset no fuso da conta (job). Débito no DESPACHO (não na puxada). Estorno = reaper pré-envio.
- first-come por ordem de despacho (não de puxada).

**lease_raia** (consumo exclusivo por raia = grupo — EFÊMERO/Redis preferível, mas verdade durável p/ reaper)
- `grupo_id` PK · `conta_id` · `chip_id` (holder) · `expira_em` timestamptz · `epoch` int
- Lease = single-owner: dá exclusividade da raia (fila) E do socket (transporte) — MESMO lease. Perdeu lease → socket fecha imediato (janela ~0). reapStale recupera lease morto.
- Atribuição é só preferência (qual chip tenta puxar primeiro); o lease é a trava dura.

═══════════════════════════════════════════
## 11. CLIQUE / REDIRECTOR (integracao-shopee + metricas)
═══════════════════════════════════════════
**redirect_wrapper** (link 302 próprio que embrulha cada link de produto)
- `id` text PK (slug curto na rota) · `conta_id`
- `batch_id` text (= campanha_id — só link de produto é embrulhado) · `grupo_id`
- `destino` text (link Shopee genérico OU afiliado — reconstruído do par canônico, NUNCA o originUrl colado)
- `criado_em`
- Carrega `(batch_id, grupo)` na rota; cache por (campanha×grupo) contra explosão.

**clique_evento** (append-only — emitido no 302)
- `id` · `conta_id` · `batch_id` · `grupo_id` · `ts` timestamptz · `tipo` enum{produto, captacao}
- Métricas casa por `(batch_id, grupo_id)`. Órfão (sem envio) = "não atribuído", nunca descartado.

═══════════════════════════════════════════
## 12. COMISSÃO + RECIBO (integracao-shopee + metricas)
═══════════════════════════════════════════
**comissao** (reconciliação idempotente por conversionId)
- `conversion_id` text PK · `conta_id`
- `campanha_id` · `grupo_id` (parse posicional de utmContent → split('-'); IMUTÁVEL após 1ª atribuição)
- `receita_ao_vivo` numeric (conversionReport — substituída, não somada, quando valida)
- `receita_validada` numeric? (validatedReport — confirmado/pagável)
- `estado` enum{ao_vivo, validada, cancelada} (cancelada = sumiu da janela = estorno; não soma)
- `janela_em` timestamptz · `atualizado_em`
- Upsert por conversionId; janelas ≤90d. Só contas com chaves.

**comissao_fora_plataforma** (balde não-atribuído)
- `conta_id` · `janela` · `total_validatedReport` numeric · `atribuido_nossas` numeric · `resto_fora` numeric
- "X de Y veio de campanhas nossas, o resto é fora do app".

**recibo_leitura** (append-only na borda — onReceipts; piso de alcance, NÃO censo)
- `id` · `conta_id` · `message_id` text (casa por messageId→envio, NUNCA número/LID→envio)
- `user_lid` text (LID = pseudônimo estável por pessoa; RISCO LGPD — finalidade/consentimento)
- `delivered_at` / `read_at` timestamptz?
- `cobertura` enum{normal, baixa} (recibo sob socket instável = cobertura baixa)
- Só positivos; piso "≥N leram", nunca taxa/%. Órfão = sinal de saúde, nunca descartado.

═══════════════════════════════════════════
## 13. ROTEADOR DE CONVITE (roteador-de-convite)
═══════════════════════════════════════════
**convite_link** (links ilimitados, cada um com seu conjunto de grupos)
- `id` text PK (slug no subdomínio próprio da conta) · `conta_id`
- `nome` text · `criterio` enum{menos_cheio} (configurável) · `habilitado` bool · `excluido_em`
- `origem_label` text? (rótulo opaco capturado da URL → métricas)

**convite_link_grupo** (N:N — grupos de destino daquele link)
- `convite_link_id` · `grupo_id` · `espaco_estimado` int (reserva otimista por clique servido — decrementa p/ não convergir)

**grupo_invite_cache** (invite code estável cacheado por chip admin)
- `grupo_id` PK · `invite_code` text (groupInviteCode via chip admin) · `lido_em` · `valido` bool
- Clique não depende do chip admin online; revogado → re-busca, persistindo falha → grupo inelegível.

**convite_clique_evento** (clique de captação — distinto do clique de produto)
- `id` · `conta_id` · `convite_link_id` · `origem_label` · `ts` · `roteado_para_grupo_id?` · `sem_grupo_elegivel` bool
- "clique sem grupo elegível" = sinal de capacidade esgotada (página de espera).

═══════════════════════════════════════════
## 14. NOTIFICAÇÕES (sistema in-app — decisão de impl)
═══════════════════════════════════════════
**notificacao** (consolida os vários "avisa o usuário" dos docs)
- `id` · `conta_id`
- `tipo` enum{grupo_descoberto, chip_caiu, chip_deslogado, chip_estacionado, chaves_shopee_falharam, despacho_incerto, reverter_parcial, resolucao_indisponivel, quota_proxima, grupo_sem_chip_admin, ...}
- `severidade` enum{info, aviso, erro}
- `titulo` · `corpo` · `payload` jsonb (ex.: grupo_id, chip_id, batch_id)
- `lida` bool · `criado_em`
- Índices: `(conta_id, lida, criado_em)`
- Gatilhos espalhados: grupo descoberto (chips/fila), chip cai/bane (transporte→chips), chaves Shopee falham (shopee), despacho_incerto (reaper), reverter parcial (controles), resolução indisponível (campanha), quota-próxima (shopee).

═══════════════════════════════════════════
## 15. CONTROLES — AUDITORIA (controles.md)
═══════════════════════════════════════════
**acao_forcar** (override explícito e auditado)
- `id` · `conta_id` · `campanha_id` · `link_cru` · `produto_canonico_id` · `grupo_id`
- `idempotency_key` text (deriva o forcado_seq; double-click = mesmo id)
- `forcado_seq` text · `quem`/`quando` (auditoria)
- Bloqueado se há pedido original ainda não-terminal p/ (produto×grupo×ciclo).

**lote_reverter** (idempotente por batch_id)
- `id` · `conta_id` · `batch_id`
- `relatorio` jsonb — por pedido: {cancelado | revogado | fora_da_janela | nao_acionavel | revogacao_pendente}
  - revogar-ao-confirmar: pedido despachado-sem-ack → revoke automático quando ack/messageId chega; permanece no relatório como "revogação pendente"
- Re-disparar lote = seguro (no-op em pedido já não-despachável; revoke de msg já apagada = no-op).

═══════════════════════════════════════════
## 16. INGESTÃO — DEDUP DURÁVEL (ingestao.md)
═══════════════════════════════════════════
**ingestao_dedup** (dedup durável cross-chip por (grupo_entrada × messageId))
- `conta_id` · `grupo_entrada_jid` text · `message_id` text
- PK `(conta_id, grupo_entrada_jid, message_id)`
- `vencedor_key` jsonb (key do vencedor — único writer das reações)
- `entregue_campanha` bool (reserva-tentativa + commit: só conta vencida após entrega confirmar; crash entre reservar/entregar = re-disparável at-least-once)
- `criado_em`
- Janela > janela anti-replay do transporte (90s + folga). Sobrevive a restart/reconnect; fonte de verdade da redução.

═══════════════════════════════════════════
## DURABLE vs EFÊMERO — resumo
═══════════════════════════════════════════
**Durável (Postgres):** conta, chip, chip_auth, chip_outbound_durable, grupo, chip_grupo, campanha, campanha_link_status, produto_canonico, produto_thumbnail, resolucao_cache, chave_shopee_conta, subid_mapa, link_afiliado_cache, template/variavel/cupom, pedido, pedido_tombstone, outbox, disparo, reserva_cooldown, despacho, saldo_diario, clique_evento, redirect_wrapper, comissao, recibo_leitura, convite_*, notificacao, acao_forcar, lote_reverter, ingestao_dedup.
**Efêmero (Redis/memória):** lease/visibility-timeout da fila (BullMQ), TtlSet `sent`/`seen` em memória, token-bucket global da chave central, versão WA-Web pinada, cache de membros_count (TTL). O `lease_raia` é a fronteira: a trava operacional pode viver no Redis, mas o reaper precisa de verdade durável p/ decidir pré/pós-envio.

═══════════════════════════════════════════
## CHAVES DE IDEMPOTÊNCIA (mapa)
═══════════════════════════════════════════
- `id_pedido` (determinístico) — chave da fila, débito de saldo, registro de despacho, tombstone, reserva (via ciclo)
- `disparo_id` (cliente) — idempotency do disparo rápido; = batch_id
- `campanha_id` — = batch_id da campanha
- `message_id` (derivado de id_pedido) — dedup no wire WhatsApp, atribuição de recibo, revoke, echo-guard
- `(grupo_entrada × message_id)` — dedup de ingestão
- `(conta × produto × grupo × ciclo_cooldown × forcado_seq)` — reserva atômica
- `conversion_id` — reconciliação de comissão
- `idempotency_key do Forçar` → `forcado_seq`
- `(shop_id, item_id)` — produto canônico
- `(conta, produto, campanha, grupo)` — link afiliado get-or-create

## Decisões de impl tomadas
- Banco = Postgres (docs citam RLS/KMS na Direcao; envelope encryption p/ secrets; INSERT ON CONFLICT p/ reserva atomica). Fila duravel = BullMQ/Redis (Direcao fila-de-envios), mas tombstone/despacho/reserva/saldo ficam em Postgres por serem a verdade terminal/idempotente.
- GRUPO virou entidade persistente com ciclo de vida {descoberto, ativo/curado, saiu, cheio, inelegivel} reconciliada com o discovery (onGroups) por upsert — conforme escopo travado. chip_grupo carrega a curadoria (pode_enviar), is_admin, participa (snapshot) e falhas_membership.
- NOTIFICACAO virou tabela unica com enum de tipo, consolidando os ~7 'avisa o usuario' espalhados (grupo descoberto, chip caiu, chaves falharam, despacho incerto, reverter parcial, resolucao indisponivel, quota proxima).
- Sub-estados de pedido (aguardando_janela/aguardando_cobertura/elegivel/em_lease) modelados como coluna sub_estado dentro do guarda-chuva 'pendente', em vez de estados de topo — para preservar 'pendente e o estado cancelavel' do doc.
- reserva_cooldown como tabela propria com PK incluindo ciclo_cooldown E forcado_seq (default '') — assim a reserva forcada convive com a reserva-tentativa do ciclo normal sem colidir, e o estado tentativa/definitiva/liberada e explicito.
- despacho como tabela separada de pedido (mapa dono id_pedido<->messageId<->batch_id), com send_chamado boolean como o discriminador pre/pos-envio que o reaper usa — e o ponto de atomicidade com saldo_diario.
- Cooldown duration: default na conta, override em campanha (coluna) e por produto (assumido como override em resolucao/produto se necessario; deixei a coluna na campanha + conta). Ciclo = floor(agora/duracao) materializado como bigint.
- outbox separada por producer-side crash-safety (campanha grava reserva+pedido+outbox na mesma tx; relay drena). pedido_tombstone pode ser fisicamente a mesma linha de pedido apos terminal, mas modelei conceitualmente separado para deixar a idempotencia duravel explicita.
- lease_raia modelado como tabela (verdade duravel p/ reaper recuperar lease morto e decidir pre/pos-envio), mesmo que a trava operacional rapida possa viver no Redis — porque o MESMO lease serve fila E socket do transporte (single-owner).
- Chave central Shopee = config de plataforma (env/KMS), NAO tabela por conta. Apenas as chaves DA CONTA viram tabela chave_shopee_conta com ciclo {ativa,invalida,revogada,sem_acesso}.
- redirect_wrapper + clique_evento separados: o wrapper e o link 302 cacheavel por (campanha x grupo); o clique_evento e append-only por tap. subid_mapa append-only e link_afiliado_cache com PK (conta,produto,campanha,grupo).
- Lifecycle/habilitar-desabilitar/excluir adicionado como colunas (habilitado bool + excluido_em soft-delete) em TODAS as entidades configuraveis (chip, grupo, campanha, template, variavel, cupom, convite_link), conforme escopo CRUD completo; desabilitar/excluir chip dispara invalidacao de atribuicao e failover de pedidos nao-despachados.
## Dependências
- FILA DE ENVIOS (substrato): define o contrato de estados do pedido (pendente/cancelado/entregue/nao_entregue), lease/visibility-timeout, depósito idempotente por id_pedido, gating por rate_key — o esquema de `pedido`/`outbox`/`lease_raia` deve casar exatamente com a escolha BullMQ vs Postgres dessa frente.
- ORQUESTRACAO DE CHIPS: dona do registro de despacho, saldo_diario, atribuicao e do lease. Tabelas despacho/saldo_diario/lease_raia/atribuicao_grupo dependem das decisoes de runtime dessa frente (atomicidade despacho+debito, semantica de send_chamado/reaper).
- INTEGRACAO ZAP (transporte): define chip_auth (formato do blob, AES-256-GCM, key_id) e chip_outbound_durable (echo-guard); o esquema de auth e o requisito de outbound durável vêm daí.
- INTEGRACAO SHOPEE: define resolucao_cache, produto_canonico/thumbnail, chave_shopee_conta (KMS handle), subid_mapa, link_afiliado_cache, comissao — campos e ciclo de vida das chaves dependem da frente Shopee.
- MONTAGEM DO POST: define o formato jsonb do `post` (envelope tipado card|midia) e as bibliotecas template/variavel/cupom — campos de cupom/template vêm dessa frente.
- FRENTE DE INFRA/MIGRATIONS: precisa decidir o ORM/migrator (provavel Drizzle/Prisma com o stack Vite/React), setup de RLS por conta_id, e o KMS/Vault para envelope encryption — pre-requisito para materializar este schema.
- FRENTE DE API/BACKEND: os endpoints CRUD + habilitar/desabilitar de todas as entidades consomem este modelo; o shape exato dos enums e FKs precisa estar alinhado com os contratos producer->fila->transporte.
## Riscos
- Lease durável vs efêmero: o MESMO lease serve fila (raia) E socket (single-owner do transporte). Se a fila for BullMQ/Redis e o lease viver só no Redis, o reaper que decide pre/pos-envio (send_chamado) precisa de verdade durável — risco de split-brain (440 em loop) se a janela 'lease expirado/socket vivo' nao for ~0. Modelei lease_raia em Postgres por isso, mas a fronteira Redis<->Postgres precisa ser resolvida na frente da fila.
- pedido vs tombstone: se pedido viver no BullMQ (Redis) e o tombstone em Postgres, ha dois lugares de verdade. Risco de replay ressuscitar pedido cancelado se o tombstone nao for consultado no deposito. Recomendo a verdade do pedido + tombstone em Postgres, com Redis so como fila de trabalho — mas isso conflita com a Direcao 'comprar BullMQ'.
- reserva_cooldown nunca-orfa: o doc exige reserva-tentativa que NUNCA vira orfa silenciosa e SEM TTL. Sem job de reconciliacao cuidadoso, grupos descobertos podem acumular reservas de pe indefinidamente travando re-divulgacao do produto. Precisa de visibilidade (notificacao) e de fechamento explicito por cobertura/cancelamento.
- send_chamado como unico discriminador pre/pos-envio: se a marcacao de send_chamado e a chamada send() nao forem corretamente ordenadas/duraveis, o reaper pode fechar 'entregue' algo que nao saiu (duplicata evitada mas entrega-fantasma) ou reabrir algo que saiu (duplicata real). Ponto critico de atomicidade.
- LGPD: recibo_leitura guarda LID (pseudonimo mas pode ser dado pessoal). Retencao, finalidade e consentimento nao estao modelados — risco de compliance; pode exigir TTL/anonimizacao na tabela.
- subid_mapa e link_afiliado_cache append-only por 90d + baked-in (campanha,grupo): explosao de linhas (1 link por produto×campanha×grupo). Sem politica de retencao/particionamento, cresce sem limite. Idem clique_evento e recibo_leitura (append-only de alto volume).
- Multi-tenant hoje e single-workspace sem auth, mas conta_id atravessa tudo e RLS e citado. Se RLS nao for ligado desde o inicio, retrofit depois e arriscado. Decisao: ligar RLS por conta_id ja, mesmo com uma conta implicita.
- id_pedido determinístico depende de hash estavel de (conta×origem×produto×grupo×ciclo). Qualquer mudanca na funcao de hash ou na definicao de ciclo_cooldown entre deploys quebra a idempotencia (replay duplicaria). A funcao de hash precisa ser versionada/congelada.
- campanha pausada automaticamente por falha de chaves Shopee: precisa de um caminho de des-pausa claro (reconectar chaves -> reativar) senao campanhas ficam presas em 'pausada' sem o usuario entender o porque alem da notificacao.