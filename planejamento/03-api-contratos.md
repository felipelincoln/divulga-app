# Contratos de API — divulga

Convenções gerais (valem para TUDO abaixo):
- Single workspace, sem auth: `conta_id` é implícito no servidor (injetado por middleware). NUNCA viaja no body/query do cliente. Os docs usam `conta_id` em todo contrato interno, mas a borda HTTP não o expõe.
- REST + JSON sobre TanStack Query (queries=GET, mutations=POST/PATCH/DELETE). Realtime via SSE (ou WS) para QR, status de envio ao vivo, saldo e notificações.
- Idempotência: mutations que geram efeito externo (disparo rápido, forçar, reverter) aceitam header `Idempotency-Key` (UUID gerado no cliente). Ver disparo-rapido.md (disparo_id = idempotency-key estável por ação) e controles.md (forçado_seq deriva da idempotency-key).
- Envelope de erro padrão: `{ error: { code, message, details? } }`. Listas paginadas: `{ items: [...], nextCursor?, total? }`.
- Toda entidade-config tem ciclo de vida pleno: CRUD + habilitar/desabilitar (pausar/ativar). Padrão `status`/`ativo` + endpoints `:enable`/`:disable`.
- Timestamps ISO-8601 UTC; o fuso da conta (config) é só para reset diário e render de janelas.

═══════════════════════════════════════════
1) CAMPANHAS  (producer 1; CRUD + pausar + forçar + reverter)
═══════════════════════════════════════════
Entidade Campanha (config persistente, distinta do "lote/batch_id em execução"):
{ id, nome, status: rascunho|ativa|pausada|arquivada,
  fonte: { tipo: grupo_entrada|colagem, grupo_entrada_id? },
  template_id, cupom_id?,            // cupom anexado (biblioteca ou ad-hoc)
  cupom_adhoc?: {...},               // ver área 6
  grupos_alvo_ids: [grupo_id...],    // fan-out
  agendamento: { janela:{inicio:"HH:MM",fim:"HH:MM"}, dias_semana:[0-6], intervalo_seg },
  cooldown_override_seg?,            // override da duração de conta
  preview: { modo: card|midia,
             card?: { titulo:bool, descricao:bool, imagem: original|paisagem, cor_fundo:"#rrggbb" } },
  criada_em, atualizada_em }

- GET    /campanhas?status=&cursor=            → lista (cards com KPIs resumidos: enviados, cliques, status do último lote)
- GET    /campanhas/:id                        → detalhe + log
- POST   /campanhas                            → cria (corpo = entidade sem id)
- PATCH  /campanhas/:id                        → edita
- POST   /campanhas/:id/pause                  → pausa (não produz novos pedidos)
- POST   /campanhas/:id/resume
- DELETE /campanhas/:id                        → arquiva (soft); pendentes seguem regra de reverter se o user pedir
- POST   /campanhas/:id/links                  → INGESTÃO MANUAL/COLAGEM: { links: ["..."] } (1 ou colagem)
        → 202 { resultado_por_linha: [{ link, status: valido|invalido|repetido|loja_nao_suportada|resolucao_indisponivel, produto_id?, motivo? }] }
        (campanha.md: relatório por linha, nunca tudo-ou-nada; resolução com 3 desfechos)
- GET    /campanhas/:id/log?cursor=            → log de status por link postado:
        [{ link_id, link, recebido_em, status: recebido|nao_disparou|concluido|parcial, motivo?,
           por_grupo:[{ grupo_id, status: entregue|nao_entregue|aguardando|em_cooldown|descoberto, motivo? }] }]
        (✅/⚠️/❌/⌛ da campanha.md §Status — agregado do feedback terminal da fila)
- GET    /campanhas/:id/lotes?cursor=          → lotes (batch) em execução, p/ reverter (batch_id=campanha_id por disparo)

Forçar (controles.md — só campanha):
- POST   /campanhas/:id/forcar                 Idempotency-Key obrigatório
        body { link | link_id, grupos_ids? }   (default = todos os grupos barrados)
        → 200 { forcado_seq, pedidos:[{grupo_id, id_pedido}], bloqueado?: {motivo:"pedido original a caminho", grupos:[...]} }
        (campanha checa pedido original não-terminal → bloqueia "já há envio a caminho")

Reverter (controles.md — por batch_id):
- POST   /lotes/:batch_id/reverter             Idempotency-Key obrigatório (idempotente por batch_id)
        → 202 { relatorio:[{ id_pedido, grupo_id, desfecho: cancelado|revogado|fora_da_janela|nao_acionavel|revogacao_pendente, motivo? }] }
        (junta os 3 estados: não-despachado→cancel; enviado→revoke; em-voo→revogar-ao-confirmar)

═══════════════════════════════════════════
2) DISPARO RÁPIDO  (producer 2; web, msg crua)
═══════════════════════════════════════════
- POST   /disparos                             Idempotency-Key = disparo_id (gerado no cliente ANTES do 1º POST)
        body { mensagem: string(não-vazia), grupos_ids: [grupo_id](≥1), midia? }
        validação no submit: msg não-vazia + ≥1 grupo, senão 422 (nenhum pedido nasce)
        → 202 { disparo_id, total_grupos, capacidade_eta? }   (web mostra ETA que a orquestração expõe, não promete instantâneo)
- GET    /disparos?cursor=                     → histórico
- GET    /disparos/:disparo_id                 → status agregado:
        { disparo_id, mensagem, estado: enviando|concluido|parcial|nenhum,
          progresso: { n:terminais, m:total },
          por_grupo:[{ grupo_id, status: entregue|nao_entregue|aguardando_cobertura, motivo? }] }
        (disparo-rapido.md §Status: "enviando N/M"; grupo sem cobertura = avisado como não-entregável-ainda)
- POST   /disparos/:disparo_id/reverter        → mesmo contrato de /lotes/:batch_id/reverter (batch_id=disparo_id; Forçar NÃO se aplica)
  REALTIME: SSE /stream/disparos/:disparo_id → eventos {grupo_id, status} ao vivo (status de envio ao vivo).

═══════════════════════════════════════════
3) CHIPS / NÚMEROS  (consumer; QR, hab/desab, status, saldo)
═══════════════════════════════════════════
Entidade Chip:
{ id, label, telefone?, status_sessao: desconectado|pareando|conectado|deslogado|estacionado,
  ativo:bool, estado_aquecimento: aquecendo|aquecido, aquecimento_ligado:bool,
  limite_diario:int, limite_efetivo_hoje:int, jitter:{min_seg,max_seg},
  saldo_restante_hoje:int, piso_cadencia_seg:int,
  janela_ativa?:{inicio,fim}, grupos_atendidos_count, criado_em }

CRUD + ciclo de vida:
- GET    /chips                                → lista (com saldo, status sessão, contadores)
- GET    /chips/:id
- POST   /chips                                → cria slot { label, limite_diario, jitter, aquecimento_ligado } (ainda sem QR)
- PATCH  /chips/:id                            → edita config (label, limite, jitter, ligar/desligar aquecimento, janela_ativa)
        (desligar aquecimento marca chip como aquecido — orquestracao-chips.md)
- POST   /chips/:id/enable  /  /disable        → ativar/desativar (desativado não recebe envios)
- DELETE /chips/:id                            → remove (descarta cred cifrada)

Conexão por QR (integracao-zap.md §Sessão):
- POST   /chips/:id/connect                    → inicia pareamento (sobe socket, dispara onQr)
- POST   /chips/:id/logout                     → desloga (descarta cred)
- REALTIME (obrigatório): SSE /stream/chips/:id/session
        eventos: { tipo:"qr", qr: "<raw>" } | { tipo:"open", telefone } | { tipo:"logged_out", motivo } | { tipo:"estacionado" }
        (onQr cru pro front pintar; onOpen; onLoggedOut → pede QR novo)
- REALTIME: SSE /stream/chips  → saldo ao vivo + status de sessão de todos os chips (saldo em tempo real)

Status/saldo agregados (console do operador — arquitetura.md §Observabilidade):
- GET    /chips/health                         → { por_chip:[{ id, saldo, limite_efetivo, estado_aquecimento, status_sessao, reconexoes }],
                                                   fila:{ profundidade, idade_head_of_line_seg }, cota_conta:{ usado, teto } }

═══════════════════════════════════════════
4) GRUPOS  (ENTIDADE persistente — decisão de impl; listar/curar/status)
═══════════════════════════════════════════
Entidade Grupo (reconciliada com discovery do transporte):
{ id, jid, subject, estado: descoberto|ativo|saiu|cheio|curado,
  membros_count?, papel_admin?:bool,        // p/ roteador de convite
  chip_preferido_id?, chip_atual_id?, coberto:bool,    // atribuição (read-only, vem da orquestração)
  e_grupo_entrada:bool,                      // grupo de entrada da campanha
  atualizado_em }

Curadoria POR CHIP (orquestracao-chips.md §Setup: user escolhe, por chip, em quais grupos pode enviar):
- GET    /chips/:id/grupos                     → grupos do snapshot do chip [{ jid, subject, habilitado:bool }]
- PUT    /chips/:id/grupos                     → { habilitados:[jid...] } (curadoria; substitui o set)
- POST   /chips/:id/grupos/rediscover          → re-lê groupFetchAllParticipating (próximo open)

Grupos como entidade (CRUD parcial — descoberta é automática, mas há ciclo de vida):
- GET    /grupos?estado=&cursor=               → lista global reconciliada
- GET    /grupos/:id                           → detalhe + qual chip atende + métricas resumidas
- PATCH  /grupos/:id                           → { e_grupo_entrada?, label_custom? }
- POST   /grupos/:id/marcar-curado | /arquivar → ciclo de vida manual
- (criação = só via discovery; não há POST manual de grupo)

═══════════════════════════════════════════
5) CUPONS  (biblioteca por-tenant; CRUD)  — montagem-do-post.md §Cupom
═══════════════════════════════════════════
Entidade Cupom:
{ id, codigo, tipo: fixo|percentual, valor:number,
  teto_desconto?:number(obrigatório se percentual), shop_id?, minimo_compra?:number,
  validade:{inicio?,fim?}, status: ativo|inativo, criado_em }
- GET    /cupons?status=&cursor=
- GET    /cupons/:id
- POST   /cupons    /  PATCH /cupons/:id  /  DELETE /cupons/:id
- POST   /cupons/:id/enable | /disable
  (validação no back: percentual exige teto; campos espelham montagem-do-post.md)

═══════════════════════════════════════════
6) TEMPLATES / VARIÁVEIS / CTA  (bibliotecas por-tenant; CRUD)
═══════════════════════════════════════════
Template (montagem-do-post.md §Template — versionado, validado na edição):
{ id, nome, corpo:string, template_version:int, status: ativo|inativo,
  preview_defaults?:{...}, criado_em }
- GET /templates  /  GET /templates/:id  /  POST /templates  /  PATCH /templates/:id  /  DELETE /templates/:id
- POST /templates/:id/enable | /disable
- POST   /templates/validar                    body { corpo } → { ok:bool, erros:[{linha,msg}] }
        (rejeita bloco não-balanceado {{tag}} sem {{/tag}} — só template válido grava)
- POST   /templates/preview                    body { corpo, produto_exemplo?, cupom_exemplo? }
        → { post:{ tipo, texto, midia?, previa? } }   (painel "como vai ficar no WhatsApp", prévia ao vivo)

Variáveis ($slug — textos alternados, sorteados):
{ id, slug:"$saudacao", valores:[string...], status }
- GET /variaveis  /  POST /variaveis  /  PATCH /variaveis/:id  /  DELETE /variaveis/:id  /  enable|disable
  (CTA = caso particular de variável/template; sem entidade separada salvo se a UI pedir botão de CTA — modelado como $variável ou bloco do template)
- GET    /templates/tags                       → tags do sistema disponíveis ($nome_produto,$preco,$preco_com_cupom,$cupom,$link_cupom,$link_produto) + variáveis do user (autocomplete do editor)

═══════════════════════════════════════════
7) MÉTRICAS  (cliques/comissão por grupo, funil)  — metricas.md
═══════════════════════════════════════════
Todas read-only, com `janela` explícita e cada número rotulado pela fonte:
- GET /metricas/visao-geral?desde=&ate=        → KPIs: cliques(tempo_real), comissao_estimada/confirmada(defasada), entregas, leitores_distintos
- GET /metricas/por-campanha?desde=&ate=       → [{ campanha_id, cliques, conversoes, comissao_estimada, comissao_confirmada, entregas }]
- GET /metricas/por-grupo?campanha_id=&desde=&ate= → idem por grupo (detecção de grupo morto pelo clique)
- GET /metricas/funil?campanha_id=             → { envio, clique, conversao }  (sem chaves → funil para no clique, flag explícita)
- GET /metricas/leitores?campanha_id=          → { leitores_distintos, ranking:[{ lid, engajamento }] }  (piso, rotulado parcial)
- GET /metricas/captacao?desde=&ate=           → cliques de convite por link/origem + "clique_sem_grupo_elegivel"
  Cada payload carrega `fonte_confiabilidade: firme|defasada|piso` e `nao_atribuido` (órfãos). Comissão nunca em tempo real.

═══════════════════════════════════════════
8) NOTIFICAÇÕES  (sistema in-app — escopo travado)  — listar/marcar lido
═══════════════════════════════════════════
Entidade Notificacao:
{ id, tipo: grupo_descoberto|chip_caiu|chip_estacionado|chaves_shopee_falharam|despacho_incerto|reverter_parcial|grupo_novo_descoberto|quota_proxima,
  severidade: info|aviso|erro, titulo, corpo, entidade_ref?:{tipo,id}, lida:bool, criada_em }
- GET    /notificacoes?lida=&cursor=           → lista
- GET    /notificacoes/unread-count            → badge
- POST   /notificacoes/:id/read  /  /notificacoes/read-all
- REALTIME: SSE /stream/notificacoes           → push ao vivo (os vários "avisa o usuário" dos docs)
  (gatilhos derivados dos docs: grupo descoberto/sem cobertura; chip caiu/banido/estacionado; chaves Shopee de conta ativa falharam → pausa+notifica; despacho_incerto pós-envio; reverter com itens não-apagáveis)

═══════════════════════════════════════════
9) ROTEADOR DE CONVITE  (captação — links ilimitados)  — roteador-de-convite.md
═══════════════════════════════════════════
Entidade LinkConvite:
{ id, slug, url_publica, origem_label?, grupos_ids:[...], criterio: menos_cheio,
  status: ativo|inativo, cliques_total, criado_em }
- GET /links-convite  /  GET /links-convite/:id
- POST /links-convite  /  PATCH /links-convite/:id  /  DELETE /links-convite/:id  /  enable|disable
  (cada link tem seu próprio conjunto de grupos; back faz roteamento 302 + reserva otimista; grupo precisa de chip admin)
- (endpoint público de redirect 302 fica fora da API do front — é serviço de borda)

═══════════════════════════════════════════
10) CONFIG  (conta / workspace — single-tenant implícito)
═══════════════════════════════════════════
- GET    /config                               → { fuso_horario, cooldown_duracao_seg, janela_ativa_padrao?, redirector_dominio? }
- PATCH  /config                               → edita (fuso define reset diário dos limites)
Chaves Shopee da conta (integracao-shopee.md §Ciclo de vida):
- GET    /config/shopee                        → { estado: ativa|invalida|revogada|sem_acesso, ultima_verificacao }  (nunca devolve o secret)
- PUT    /config/shopee                        → { app_id, app_secret }  (envelope encryption no back; health-check ao salvar)
- POST   /config/shopee/health-check           → revalida (dispara sinal de chaves)
- DELETE /config/shopee

═══════════════════════════════════════════
REALTIME / STREAMING — resumo (SSE, um endpoint por preocupação)
═══════════════════════════════════════════
- /stream/chips/:id/session   → QR cru + open + logged_out + estacionado   (necessário p/ pintar QR)
- /stream/chips               → saldo ao vivo + status de sessão de todos
- /stream/disparos/:id        → status de envio ao vivo por grupo (enviando N/M)
- /stream/notificacoes        → push de avisos in-app
- (opcional) /stream/campanhas/:id/log → reações ⌛→✅/⚠️/❌ ao vivo no log

PAYLOADS-CHAVE (forma):
- Pedido (interno, NÃO exposto cru ao front; arquitetura.md): { id_pedido, conta_id, grupo_id, origem, batch_id, rate_key, post, template_version?, politica? }
- Post renderizado (montagem): { tipo: card|midia, texto, midia?, previa?:{titulo,descricao,imagem} }
- Evento de clique (métricas, interno): { batch_id, grupo_id, ts }
- Resolução de produto (campanha→shopee): desfecho ∈ {resolvido{nome,preco,imagem,comissao}, invalido_definitivo, falha_transitoria}
- Status por grupo (campanha/disparo): entregue | nao_entregue | aguardando_cobertura | em_cooldown | descoberto

## Decisões de impl tomadas
- conta_id NUNCA viaja na borda HTTP — é injetado no servidor (single workspace sem auth, conforme escopo travado). Os docs o usam internamente em todo contrato, mas a API REST não o expõe.
- Realtime = SSE (Server-Sent Events) como default em vez de WebSocket, porque todos os fluxos ao vivo dos docs são server→client unidirecionais (QR, saldo, status de envio, notificações). WS só se a UI precisar de bidirecionalidade — não precisa hoje.
- Distinção Campanha (config persistente, com id) vs. Lote/batch_id (execução de um disparo da campanha). Reverter opera sobre batch_id/lote, não sobre a entidade campanha. Endpoint /campanhas/:id/lotes expõe os batches para a UI de reverter.
- Idempotency-Key via header HTTP padrão para as 3 mutations com efeito externo (disparo, forçar, reverter). No disparo rápido a chave É o disparo_id (doc manda gerar no cliente antes do 1º POST); em forçar ela origina o forçado_seq.
- Grupo modelado como entidade com estado {descoberto|ativo|saiu|cheio|curado}, sem POST manual de criação (descoberta é automática via discovery do transporte); só PATCH/ciclo-de-vida manual. Atribuição (chip_preferido/atual, coberto) é read-only na entidade — vem da orquestração, o user não escolve chip na mão (orquestracao-chips.md).
- Curadoria de grupos é POR CHIP (PUT /chips/:id/grupos com o set de JIDs habilitados), espelhando 'o usuário curadoria, por chip, em quais grupos pode enviar'. A entidade Grupo global é a visão reconciliada; a curadoria vive na relação chip×grupo.
- CTA não vira entidade separada por default — é modelado como $variável ou bloco condicional do template (montagem-do-post.md não define CTA como entidade própria). Só viraria entidade se uma tela específica de CTA aparecer.
- Notificações: derivei o enum de tipos diretamente dos 'avisa o usuário' espalhados nos docs (grupo descoberto, chip caiu/estacionado, chaves Shopee falharam, despacho_incerto, reverter parcial, quota próxima). Severidade info|aviso|erro para a UI.
- Métricas sempre carregam fonte_confiabilidade (firme|defasada|piso) e janela explícita no payload — é exigência central do metricas.md (nunca misturar clique firme com comissão defasada com recibo-piso).
- POST /campanhas/:id/links serve tanto colagem múltipla quanto link único; resposta é relatório-por-linha (nunca tudo-ou-nada), espelhando a resolução de 3 desfechos da campanha.
- Endpoint público de redirect 302 (clique de produto e de convite) fica FORA da API do front — é serviço de borda consumido por métricas; só os agregados aparecem na API.
- Secret Shopee nunca volta no GET (write-only via PUT; envelope encryption no back) — integracao-shopee.md §Segredos.
## Dependências
- Frente DOMÍNIO/SCHEMA (entidades + máquina de estados): os payloads aqui assumem o modelo de dados de Campanha, Chip, Grupo (entidade nova), Cupom, Template, Variável, Notificação, LinkConvite, Lote/batch. Os estados (status_sessao do chip, estado do grupo, status terminal do pedido) precisam ser fixados em conjunto com a frente de schema.
- Frente FILA/ORQUESTRAÇÃO: GET /chips/health e os campos saldo_restante/limite_efetivo/piso_cadencia/fila.profundidade dependem do que a orquestração expõe; o capacidade_eta do disparo rápido vem da orquestração ('web mostra a capacidade/ETA que a orquestração expõe').
- Frente TRANSPORTE/zap: o stream de sessão (QR/open/logged_out) e a curadoria por chip dependem dos hooks onQr/onOpen/onLoggedOut/onGroups. O rediscover depende do groupFetchAllParticipating no próximo open.
- Frente PRODUCER (campanha + disparo rápido): /campanhas/:id/links, /forcar, /disparos e os feedbacks terminais que alimentam /log e /disparos/:id dependem da lógica de fan-out, dedup, cooldown e agregação de status.
- Frente CONTROLES: /lotes/:batch_id/reverter e /campanhas/:id/forcar dependem do contrato producer→fila (cancel) e do hook revoke do transporte + mapa id_pedido↔messageId mantido pelos chips.
- Frente SHOPEE: /config/shopee (ciclo de vida das chaves) e os campos de comissão das métricas dependem da integração (health-check, sinal de chaves, conversionReport/validatedReport).
- Frente MÉTRICAS: todos os GET /metricas dependem do redirector de clique, do onReceipts e do relatório de comissão — só agregam contratos públicos das outras camadas.
- Frente UI (satnaing/shadcn-admin): TanStack Router/Query consomem estes contratos; a forma das listas paginadas {items,nextCursor} e dos streams SSE precisa casar com os hooks do template.
## Riscos
- O par 'entidade Campanha (config)' vs 'batch_id/lote (execução)' não está explicitado nos docs — eu derivei. Se a frente de schema modelar campanha como execução única, /campanhas/:id/lotes e o roteamento de reverter por batch_id precisam ser reconciliados (risco de retrabalho nos endpoints de reverter/log).
- Reverter é por batch_id, mas o front precisa de uma forma de DESCOBRIR os batch_ids ativos de uma campanha (criei /campanhas/:id/lotes). Se a granularidade real for 'reverter o último disparo' vs 'reverter um disparo específico', a UI muda.
- SSE vs WebSocket: assumi SSE. Se o template satnaing/infra de hosting tiver atrito com SSE (proxies, timeouts, limite de conexões por browser ~6), pode ser preciso multiplexar streams num único /stream ou migrar p/ WS — afeta vários endpoints realtime.
- Curadoria por-chip (PUT /chips/:id/grupos) vs entidade Grupo global pode gerar inconsistência de fonte-de-verdade: um grupo pode estar habilitado em 2 chips no snapshot, mas a atribuição garante 1 chip por vez. Precisa ficar claro na UI que curadoria=elegibilidade, atribuição=runtime (read-only).
- O escopo cita 'CTA/variáveis' como área de CRUD, mas os docs não definem CTA como entidade. Modelei como variável/template. Se a UI exigir uma tela dedicada de CTA com botões/links estruturados, falta um contrato (risco de lacuna).
- Notificações: o enum de tipos foi derivado dos 'avisa o usuário' dispersos; pode faltar algum gatilho (ex.: avisos de quota Shopee 10030, grupo cheio no roteador). Tratar o enum como extensível.
- despacho_incerto e 'reverter parcial / revogacao_pendente' são estados transitórios sutis (controles.md / orquestracao-chips.md) — o contrato de /reverter expõe esses desfechos, mas a UI precisa lidar com 'revogação pendente' que resolve depois (assíncrono), não no retorno síncrono do POST. Risco de UX confusa se não houver atualização via stream/polling do relatório do lote.
- Métricas com fonte_confiabilidade e janela ≤90 dias: a reagregação idempotente por conversionId (estimada→confirmada substitui, não soma) é responsabilidade do back; o front só exibe, mas precisa rotular claramente 'ao vivo vs confirmado' senão o número 'anda' sem o usuário entender.