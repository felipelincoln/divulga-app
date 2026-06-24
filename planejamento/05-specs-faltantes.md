# Plano de implementação — lacunas dos docs resolvidas

Li os 12 docs de comportamento. Eles cravam o COMPORTAMENTO (contratos, garantias, máquinas de estado), mas deixam abertos os detalhes de IMPLEMENTAÇÃO abaixo. Enumero cada lacuna e RESOLVO. Premissa de escopo travada: single-workspace (`conta_id` fixo, sem auth/billing/onboarding), CRUD + habilitar/desabilitar pleno em todas as entidades, WhatsApp/Shopee mockáveis, tudo local.

---

## 1) SISTEMA DE NOTIFICAÇÕES

Os docs dizem "avisa o usuário" em 7+ lugares, mas nunca definem o modelo. Catálogo de eventos extraído (com a frase-fonte):

| evento | doc-fonte | severidade | entidade alvo | acionável? |
|---|---|---|---|---|
| `grupo_descoberto` (nenhum chip participa; pedido espera indefinidamente) | orquestracao-chips L60, fila L12, campanha L31 | warning | grupo | sim → conectar/curar chip, ou Reverter o pedido |
| `chip_caiu` / `chip_banido` (loggedOut/forbidden/device_removed) | integracao-zap L54, orquestracao-chips L55,85 | error | chip | sim → reconectar (QR novo) |
| `chip_estacionado` (teto de reconexões consecutivas estourou) | integracao-zap L59 | error | chip | sim → reconectar |
| `chip_440_loop` (connectionReplaced em loop = bug de orquestração) | integracao-zap L55 | error | chip | não (alarme interno) |
| `chaves_shopee_falharam` (chave de conta ATIVA virou inválida/sem-acesso em operação → campanha pausada) | integracao-shopee L26,47, montagem n/a | error | campanha + credencial | sim → reconectar chaves |
| `despacho_incerto` (número caiu após chamar send; reaper fechou "entregue" conservador) | orquestracao-chips L56, arquitetura L90 | warning | pedido/grupo | não (informativo, anti-duplicata já aplicado) |
| `chave_central_quota` (token-bucket/circuit-breaker da chave central perto/aberto) | integracao-shopee L18 | warning | conta (global) | não |
| `resolucao_esgotou` (falha-transitória Shopee esgotou o teto → "resolução indisponível") | campanha L15 | warning | link/campanha | parcial → Forçar não aplica; reenfileirar manual |
| `captacao_sem_grupo` (clique de convite sem grupo elegível = capacidade esgotada) | metricas L16, roteador L16 | warning | link de convite | sim → abrir grupo novo / adicionar grupo ao link |
| `reverter_nao_acionavel` (revoke fora da janela, ou número que enviou está deslogado) | controles L29 | warning | lote (batch) | parcial (relatório do Reverter) |
| `grupo_perdido_membership` (membership apodreceu confirmada: "não sou participante") | orquestracao-chips L62, integracao-zap L50 | warning | grupo | sim → recurar/reatribuir |
| `revogacao_pendente` (pedido em-voo marcado revogar-ao-confirmar) | controles L25 | info | pedido/lote | não (resolve sozinho) |

### Modelo de notificação (decisão)
Tabela única `notificacao`:
- `id` · `conta_id` · `tipo` (enum do catálogo acima) · `severidade` ∈ {info, warning, error} · `titulo` · `corpo`
- `entidade_tipo` ∈ {chip, grupo, campanha, disparo, credencial, link_convite, lote, conta} · `entidade_id` (FK fraca, para deep-link na UI)
- `acao` (opcional): `{rotulo, rota}` — ex.: `{"Reconectar","/chips/:id/qr"}` — habilita o botão de resolução in-app
- `lido_em` (nullable) · `resolvido_em` (nullable) · `dedup_key` · `criado_em`
- **Dedup/coalescência:** `dedup_key = hash(tipo × entidade_id × janela)` com `INSERT ON CONFLICT DO UPDATE` que incrementa `contador` e bump `criado_em` — um chip que pisca não gera 50 notificações; vira "1 (×N desde …)". Mesma mecânica de reserva atômica que a campanha já usa (campanha L29).
- **Auto-resolução:** eventos com contraparte (chip reconectou, grupo coberto, chaves revalidaram) marcam `resolvido_em` automaticamente pelo emissor do estado oposto. Notificação não vira lixo permanente.

### Onde aparece (decisão)
- **Sino global no header** (badge = count de não-lidas) — componente do template shadcn-admin.
- **Painel/drawer** lista por severidade, com botão de ação quando `acao` existe (deep-link à entidade).
- **Realtime:** Supabase Realtime (postgres_changes na tabela `notificacao` filtrado por `conta_id`) → invalida a query TanStack. Mockável local: o mesmo INSERT dispara o canal.
- **Inline na entidade:** chip caído mostra badge vermelho no card do chip; grupo descoberto, badge no grupo; campanha pausada por chaves, banner na campanha. A notificação é o registro durável; o badge inline é projeção da mesma linha.

---

## 2) GRUPOS COMO ENTIDADE (ciclo de vida + reconciliação com discovery)

Os docs tratam grupo ora como JID (transporte), ora como raia (fila), ora como entidade curada (chips). Decisão: **promover grupo a entidade persistente** `grupo`.

### Modelo
- `id` (interno, estável) · `conta_id` · `jid` (`@g.us`) · `nome` (subject do snapshot) · `estado` · `descoberto_em` · `ultimo_snapshot_em`
- **Estado** ∈ {`descoberto`, `ativo`, `cheio`, `saiu`, `arquivado`}:
  - `descoberto` — apareceu no `onGroups` mas o usuário ainda não curou nenhum chip pra ele (default ao surgir no discovery).
  - `ativo` — ≥1 chip curado pode enviar (entra na atribuição).
  - `cheio` — atingiu o limite de membros do WhatsApp (relevante ao roteador de convite; vem de `groupMetadata`).
  - `saiu` — todos os chips saíram/foram removidos (membership apodreceu confirmada, orquestracao-chips L62).
  - `arquivado` — o usuário desabilitou o grupo (CRUD: habilitar/desabilitar). Não recebe envio nem entra na atribuição, mas histórico/métricas preservados.
- **`grupo` é distinto de `grupo_chip`** (tabela de associação chip↔grupo, do snapshot de membership + flag de curadoria `pode_enviar`). Um grupo tem N chips participantes; a curadoria por chip mora em `grupo_chip.pode_enviar`.

### Reconciliação com o discovery (decisão)
O `onGroups{jid,subject}[]` chega no `open` de cada chip (snapshot, integracao-zap L48). Reconciliador:
- **upsert por (conta × jid):** jid novo → cria `grupo` em `descoberto` + emite notificação `grupo_descoberto`? Não — `grupo_descoberto` é só quando há PEDIDO esperando sem cobertura. O surgimento no discovery é silencioso (entra como `descoberto`, espera curadoria).
- **`grupo_chip`:** marca presença (chip↔grupo) do snapshot. Sumir do snapshot de UM chip ≠ grupo morto — só remove aquela associação. Aplica o anti-flap do doc (orquestracao-chips L62): **não invalida na 1ª falha**; exige revalidação via `groupMetadata` ou N falhas antes de marcar `grupo_chip` como perdido.
- **`saiu`:** só quando o ÚLTIMO `grupo_chip` válido cai.
- **Discovery é snapshot, não evento contínuo** (gap explícito em integracao-zap L50): a reconciliação roda no `open` e no erro de send "não sou participante". Não há `participants.update` re-alimentando — documentado como limitação.
- A raia da fila usa `grupo_id` interno (estável), não o JID — assim recriar/renomear o grupo no WhatsApp não perde a fila.

---

## 3) CONECTAR CHIP SEM ONBOARDING (fluxo QR/sessão a partir de "app pronto")

Docs: "usuário conecta cada chip via QR" (orquestracao-chips L9), hooks `onQr/onOpen/onLoggedOut` (integracao-zap). Falta o fluxo concreto.

### Decisão
- **Tela Chips** é a home funcional (ver §4). Botão "Conectar chip" → cria linha `chip` em estado `aguardando_qr` e sobe o runner do transporte pra esse número (socket novo, `loadAuth` retorna `null` = pareamento fresco).
- **QR streaming:** `onQr(qrString)` → grava em `chip.qr_atual` (ou canal Realtime efêmero) → a UI pinta o QR (lib `qrcode.react`). QR rotaciona (Baileys reemite); a UI sempre mostra o último.
- **`onOpen(phone)`** → estado `chip.estado = conectado`, grava `phone`, dispara discovery (`groupFetchAllParticipating` → §2). Limpa `qr_atual`.
- **`onLoggedOut`** → estado `desconectado`/`banido`, descarta cred cifrada, emite notificação `chip_caiu`, oferece ação "Reconectar" (novo QR). Reutiliza a MESMA linha `chip` (não cria outra) — preserva label, curadoria de grupos, histórico.
- **Estados do chip (máquina):** `aguardando_qr → conectado → (aquecendo|aquecido)` · `conectado → desconectado(transitório, reconectando) → conectado` · `→ banido/estacionado(terminal, pede QR)`. Os estados de aquecimento (orquestracao-chips L21) são ortogonais ao estado de conexão.
- **Auth cifrado:** `saveAuth(blob)` cifra AES-256-GCM com `key_id` antes do banco (tabela `chip_auth`), `loadAuth` decifra. Chave de cripto via env (local) / KMS (prod). Cripto fora do transporte (integracao-zap L12,71).
- **Mock local:** um transporte fake que emite `onQr` (QR fixo de teste), aceita "scan" via botão dev, emite `onOpen` + `onGroups` semeados. Permite e2e local sem WhatsApp real.

---

## 4) APP SEM LOGIN (boot, empty states, seed)

### Decisão
- **`conta_id` único fixo** (constante/env `CONTA_PADRAO`). Toda query carimba esse id (mesma forma multi-tenant dos docs, só sem auth na frente). Migração futura pra multi-conta não muda o shape dos contratos.
- **Boot:** app abre direto no shell shadcn-admin (sidebar + header com sino). Rota inicial = **Chips** (a única coisa que exige ação humana: conectar número via QR).
- **Empty states por tela:**
  - Chips vazio → "Conecte seu primeiro chip" + botão QR.
  - Grupos vazio → "Conecte um chip pra descobrir seus grupos".
  - Campanhas/Disparos vazios → CTA de criar (mas disabled com tooltip até haver ≥1 chip conectado e ≥1 grupo curado).
  - Métricas vazias → "Sem envios ainda".
- **Seed (dev/local):** seed opcional que cria a conta padrão, 1 template default (o exemplo De/Por de montagem-do-post L34), cupom de exemplo, fuso `America/Sao_Paulo`, e (com o transporte mock) 2 chips fake + grupos semeados. Em prod o seed cria só a conta padrão + template default + fuso.
- **Config de conta** (entidade `conta_config`): fuso horário (reset diário, orquestracao-chips L28), janela ativa anti-ban (default 24h, anti-ban L80), duração de cooldown default (campanha L27), chaves Shopee da conta (opcional). CRUD numa tela Configurações.

---

## 5) FORMATOS/DECISÕES CONCRETAS FALTANTES

### 5a) `id_pedido` (formato concreto)
Docs dizem "hash determinístico de (conta × origem × …)". Decisão: `id_pedido = base32( sha256( conta_id ∥ origem ∥ … ∥ [forçado_seq] ) )[:26]` (ULID-like, 26 chars, URL-safe). Domínios:
- campanha: `sha256(conta ∥ "campanha" ∥ produto_canonico ∥ grupo_id ∥ ciclo_cooldown [∥ forçado_seq])` (campanha L44).
- disparo: `sha256(conta ∥ "rapido" ∥ disparo_id ∥ grupo_id)` (disparo L14).
- `forçado_seq = sha256(idempotency_key_da_acao_forcar)[:8]` (campanha L33, controles L15) — NÃO contador.

### 5b) `messageId = f(id_pedido)` (derivação concreta)
WhatsApp message id é string ~ `3EB0` + hex uppercase. Decisão: `messageId = "3EB0" + sha256(id_pedido).hex().upper()[:28]` — determinístico, estável entre reenvios (orquestracao-chips L49, integracao-zap L23,76). Mapa dono `id_pedido ↔ messageId ↔ batch_id` na tabela `despacho` dos chips.

### 5c) Evento de clique do redirector (forma concreta)
Decisão: redirector = rota 302 no domínio próprio `/r/:batch_id/:grupo_id/:token` → destino Shopee reconstruído de `(shopId,itemId)`. No hit, emite evento `clique{batch_id, grupo_id, ts}` (integracao-shopee L26, metricas L18,30) numa tabela append-only `clique_evento`. `batch_id` aqui é sempre `campanha_id` (só link de produto é embrulhado). Captação tem rota irmã `/c/:link_convite_id/:origem` → evento de clique de convite distinto (metricas L31).

### 5d) Piso de cadência em runtime (fórmula concreta)
Decisão: `piso_segundos = ceil( (janela_ativa_horas × 3600) / limite_efetivo_do_dia )` (anti-ban L80). `limite_efetivo` = limite cheio, ou o teto reduzido da rampa de aquecimento. Recomputa em: passo da rampa, reset diário (fuso da conta), mudança de config. Usa limite DO DIA, não saldo restante. Jitter = ±aleatório curto em volta do piso (config por chip, ex. 1–5s). O chip mantém `proximo_envio_permitido_em` por número; só despacha quando `agora ≥ esse ts`.

### 5e) Janela ativa (formato)
Decisão: `conta_config.janela_ativa = {inicio_hora, fim_hora}` no fuso da conta (default 0–24). Alimenta o piso (5d). Distinta da "política de agendamento" do pedido (janela/dias/intervalo da campanha, que vive no envelope e é executada pela fila).

### 5f) Outbox + relay (mecanismo concreto)
Decisão: tabela `outbox` (pedido + reserva de cooldown gravados na MESMA transação que o INSERT na outbox — campanha L49, disparo L13). Worker relay at-least-once lê outbox → deposita na fila (BullMQ/Redis, fila-de-envios L54) → marca outbox entregue. `id_pedido` determinístico cobre replay (upsert idempotente na fila). Tombstone durável por `id_pedido` numa tabela `pedido_tombstone` (sobrevive ao terminal/cancelado — fila L26,48).

### 5g) Reaper de número morto (gatilho concreto)
Decisão: job periódico que varre leases expirados de chips em estado terminal/morto e ramifica por `send_chamado` (arquitetura L63, orquestracao-chips L55-57):
- `send_chamado=true` → `despacho_incerto`: fecha pedido `entregue`, emite notificação, nunca reenvia.
- `send_chamado=false` → estorna débito, limpa `despacho`, reabre pedido pra failover, reserva de cooldown fica de pé.

### 5h) Lease (mecanismo concreto, compartilhado fila+transporte)
Decisão: lease por (conta × grupo/raia) e por (conta × número) numa tabela `lease{recurso, owner, expira_em}` com renovação por heartbeat curto. É o MESMO lease que dá: consumo exclusivo por raia (fila), single-owner do socket (transporte L16-20), e 1-chip-por-grupo (chips). Runner do transporte checa o lease no loop curto e faz `stop()` imediato ao perder (janela lease-expirado/socket-vivo ~0). Implementável sobre Redis (SET NX PX + renovação) ou advisory lock do Postgres.

### 5i) Reserva de cooldown (chave e tabela concretas)
Decisão: tabela `cooldown_reserva{conta_id, produto_canonico, grupo_id, ciclo, forçado_seq?, estado, criado_em}` com UNIQUE(conta, produto, grupo, ciclo, forçado_seq) + `INSERT ON CONFLICT DO NOTHING` (campanha L29). `ciclo = floor(agora/duracao)`. Estado {tentativa, definitiva, liberada} (campanha L30).

### 5j) Status agregado de campanha/disparo (projeção)
Decisão: tabela `link_status` (campanha) registra o conjunto esperado de pedidos por link (contagem por grupo, campanha L60) e agrega terminais → ⌛/✅/⚠️/❌; a ingestão lê o final e aplica a reação (`react`) monotônica. Disparo: projeção `enviando N/M` por `disparo_id` na web (disparo L30).

## Decisões de impl tomadas
- NOTIFICACOES: tabela unica `notificacao` (tipo enum, severidade info/warning/error, entidade_tipo+entidade_id pra deep-link, acao opcional {rotulo,rota}, lido_em, resolvido_em, dedup_key). Catalogo de 12 eventos extraido das frases 'avisa o usuario' dos docs.
- NOTIFICACOES: coalescencia via dedup_key=hash(tipo x entidade x janela) com INSERT ON CONFLICT DO UPDATE +contador (chip que pisca nao floda). Auto-resolucao quando o estado oposto ocorre (chip reconecta, grupo coberto).
- NOTIFICACOES: aparece em sino global no header (badge nao-lidas) + drawer por severidade + badge inline na entidade; realtime via Supabase postgres_changes invalidando query TanStack; mockavel local pelo mesmo INSERT.
- GRUPO-ENTIDADE: tabela `grupo` (id interno estavel != jid) com estado {descoberto, ativo, cheio, saiu, arquivado}; tabela de associacao `grupo_chip` (snapshot membership + flag curadoria pode_enviar). A raia da fila usa grupo_id interno, nao o jid.
- GRUPO-ENTIDADE: reconciliacao roda no onOpen (snapshot onGroups) e no erro de send 'nao sou participante'; surgimento no discovery e silencioso (entra descoberto); grupo_descoberto so notifica quando HA pedido esperando sem cobertura; anti-flap (nao invalida na 1a falha) antes de marcar grupo_chip perdido; 'saiu' so quando cai o ultimo grupo_chip.
- CONECTAR CHIP: botao 'Conectar chip' cria linha chip aguardando_qr e sobe runner (loadAuth null=fresco); onQr pinta QR (qrcode.react) com rotacao; onOpen grava phone+dispara discovery; onLoggedOut reusa a MESMA linha chip (preserva label/curadoria/historico) e oferece Reconectar. Estado de conexao ortogonal ao estado de aquecimento.
- SEM LOGIN: conta_id unico fixo (env CONTA_PADRAO) carimbado em toda query; boot direto no shell shadcn-admin com rota inicial Chips; empty states por tela; CTAs de campanha/disparo disabled ate haver >=1 chip + >=1 grupo curado; seed cria conta+template default(De/Por)+fuso, e em dev tambem transporte mock com chips/grupos semeados.
- CONFIG DE CONTA: entidade conta_config (fuso, janela_ativa default 24h, duracao_cooldown default, chaves Shopee opcionais) numa tela Configuracoes.
- id_pedido = base32(sha256(conta || origem || ...))[:26] (ULID-like); dominios distintos por origem (campanha: produto x grupo x ciclo [x forcado_seq]; rapido: disparo_id x grupo). forcado_seq = sha256(idempotency_key)[:8], nao contador.
- messageId = '3EB0' + sha256(id_pedido).hex().upper()[:28] — deterministico, estavel entre reenvios; mapa id_pedido<->messageId<->batch_id na tabela despacho dos chips.
- CLIQUE: redirector 302 /r/:batch_id/:grupo_id/:token reconstroi destino de (shopId,itemId) e emite clique{batch_id,grupo_id,ts} append-only; rota irma /c/:link_convite_id/:origem pra captacao.
- PISO DE CADENCIA: piso_segundos = ceil(janela_ativa_horas*3600 / limite_efetivo_do_dia); usa limite do dia (nao saldo); recomputa em passo de rampa, reset diario e mudanca de config; chip guarda proximo_envio_permitido_em por numero; jitter +- em volta do piso.
- OUTBOX+RELAY: pedido+reserva+insert outbox na mesma transacao; worker relay at-least-once deposita na fila (BullMQ/Redis); tombstone duravel por id_pedido em tabela propria sobrevive ao terminal/cancelado.
- REAPER: job periodico varre leases expirados de chips mortos e ramifica por send_chamado (true->despacho_incerto fecha entregue+notifica; false->estorna debito, limpa despacho, reabre failover, reserva de pe).
- LEASE UNICO: tabela lease{recurso,owner,expira_em} com heartbeat curto compartilhada por raia(fila), numero(socket transporte) e 1-chip-por-grupo; runner do transporte faz stop() imediato ao perder; implementavel sobre Redis SET NX PX ou advisory lock Postgres.
- COOLDOWN: tabela cooldown_reserva UNIQUE(conta,produto,grupo,ciclo,forcado_seq) com ON CONFLICT DO NOTHING; ciclo=floor(agora/duracao); estados tentativa/definitiva/liberada.
- STATUS AGREGADO: tabela link_status registra conjunto esperado de pedidos por link e agrega terminais em ⌛/✅/⚠️/❌ (campanha); ingestao aplica reacao monotonica; disparo mostra enviando N/M por disparo_id na web.
## Dependências
- FILA DE ENVIOS (substrato): BullMQ/Redis com atraso (gating de janela), rate-limit por rate_key, lease/visibility-timeout. Notificacoes/reaper/relay dependem do shape de estados da fila (pendente/aguardando_janela/aguardando_cobertura/terminal).
- TRANSPORTE/ZAP: hooks onQr/onOpen/onLoggedOut/onGroups/send/onInbound/onReceipts/revoke e o transporte MOCK local. Conectar-chip, grupo-entidade (discovery) e notificacoes de chip dependem desses hooks.
- ORQUESTRACAO-CHIPS: registro de despacho (mapa id_pedido<->messageId<->batch_id), saldo diario, debito atomico, rampa de aquecimento, lease de raia. Reaper, piso de cadencia e despacho_incerto vivem aqui.
- CAMPANHA + DISPARO RAPIDO (producers): geram id_pedido deterministico, outbox+relay, reservas de cooldown, roteiam feedback terminal. Status agregado e notificacoes de resolucao/chaves dependem deles.
- INTEGRACAO SHOPEE: ciclo de vida das chaves da conta (sinal de chaves), quota/circuit-breaker da chave central, redirector de clique. Notificacoes chaves_shopee_falharam e chave_central_quota dependem do sinal de chaves.
- INGESTAO: aplica reacao monotonica de status na mensagem de entrada; dedup duravel cross-chip (echo-guard duravel). Status agregado da campanha fecha pela ingestao.
- METRICAS: consome clique_evento, onReceipts e relatorio de comissao; le base de entregas do producer. Captacao_sem_grupo e funil dependem dela.
- TEMPLATE base shadcn-admin (Vite+React19+Tailwind v4+shadcn+TanStack Router/Query) + Supabase (Postgres/RLS/Realtime). Sino de notificacao, drawer e realtime usam esse stack.
- CONTROLES + ROTEADOR DE CONVITE: Reverter (cancel por batch_id + revoke por messageId) e links de convite. Notificacoes reverter_nao_acionavel e captacao_sem_grupo dependem deles.
## Riscos
- O lease unico compartilhado (raia da fila + socket do transporte + 1-chip-por-grupo) e o ponto de falha mais critico: se a janela 'lease expirado, socket ainda vivo' nao for ~0, vira split-brain real (dois sockets na mesma cred = 440 em loop, integracao-zap L19). BullMQ nao expoe esse lease nativamente — precisa ser construido por cima (Redis SET NX PX/advisory lock) e amarrado ao loop curto do runner. Risco de descasamento entre o lease do BullMQ e o lease do socket.
- messageId deterministico derivado do id_pedido (3EB0+sha256) e uma SUPOSICAO sobre o formato aceito pelo WhatsApp/Baileys; o doc nao valida o formato real do message id. Se o Baileys rejeitar/normalizar o id custom, quebra a dedupe-no-wire e o reenvio-preso-ao-numero. Precisa validar contra a lib pinada antes de produzir.
- Discovery e snapshot, nao evento continuo (gap explicito integracao-zap L50): sem participants.update/groups.update, a entidade grupo so reconcilia no open e no erro de send. Grupo que esvazia/enche ou vira so-admin entre opens fica defasado — o estado 'cheio'/'saiu' pode atrasar e gerar atribuicao a grupo invalido.
- Quota da chave central Shopee e ponto unico global (integracao-shopee L14): uma conta abusiva cega todas. Em single-workspace o risco e baixo agora, mas o token-bucket/circuit-breaker precisa existir desde ja senao testes de carga local nao cobrem o caminho de degradacao.
- Coalescencia de notificacoes por dedup_key: se a janela for mal dimensionada, ou floda (chip piscando gera N linhas) ou esconde eventos distintos sob um contador. Precisa de janela por-tipo, nao global.
- Reaper + despacho_incerto e uma aposta conservadora (fecha 'entregue' sem confirmacao real): pode marcar como entregue algo que nao saiu se send_chamado for gravado cedo demais. A atomicidade do par despacho/send_chamado (arquitetura L63) e fina e facil de errar na implementacao.
- Auth state cifrado (AES-256-GCM com key_id) + serializacao do reaper de loggedOut (nenhum saveAuth em voo regrava cred apos onLoggedOut, integracao-zap L54): condicao de corrida sutil; um saveAuth atrasado ressuscita sessao morta no banco. Difícil de testar sem o transporte real.
- Egress por IP de datacenter e o gatilho de ban nº1 observado ('roda local, bane em producao', integracao-zap L86); proxy por sessao NAO esta implementado e e item de Direcao. O e2e real (chips+credencial) no fim corre risco alto de ban sem proxy residencial BR — limitar a piloto pequeno.
- Formato do utmContent com 2 subIds (campanha+grupo) e caminho critico da reconciliacao por grupo e NAO confirmado contra o relatorio real (integracao-shopee L109). Se o separador/parse posicional divergir, a metrica de comissao por grupo quebra silenciosamente.