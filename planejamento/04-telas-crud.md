# Inventário de telas — divulga (mapeado ao satnaing/shadcn-admin)

Base já scaffolded em `/Users/felipe/Repos/divulga-ui` (template `shadcn-admin`: Vite + React 19 + Tailwind v4 + shadcn + TanStack Router + TanStack Query). Rotas em `src/routes/_authenticated/*`, telas em `src/features/*`. Já existem stubs vazios para `campanhas`, `disparo`, `cupons`, `metricas`, `numeros`. O padrão CRUD canônico do template (a copiar para TODA entidade) é o de `features/tasks` e `features/users`:

**Padrão CRUD de referência (por entidade):** `index.tsx` (Header + Main + Table + Dialogs + Provider) · `components/<ent>-provider.tsx` (context com `open: 'create'|'update'|'delete'|...` + `currentRow`) · `<ent>-table.tsx` (usa `components/data-table/*`) · `<ent>-columns.tsx` · `<ent>-primary-buttons.tsx` (botão "Criar") · `data-table-row-actions.tsx` (editar/pausar/ativar/excluir por linha) · `<ent>-dialogs.tsx` (orquestra os modais) · `<ent>-mutate-drawer.tsx` OU `<ent>-action-dialog.tsx` (criar/editar) · `<ent>-delete-dialog.tsx` / `<ent>-multi-delete-dialog.tsx` · `data/schema.ts` (zod) + `data/data.tsx` (mock). Habilitar/desabilitar = `Switch` na coluna + ação na row-action (não precisa de modal).

**Componentes shadcn/template a reusar:** `components/data-table/{column-header,faceted-filter,toolbar,pagination,view-options,bulk-actions}` · `ui/{table,dialog,sheet,form,command,select,switch,badge,tabs,card,alert,alert-dialog,popover,calendar,textarea,checkbox,radio-group,tooltip,sonner(toast),scroll-area,separator,skeleton}` · `confirm-dialog.tsx` (destrutivo: excluir/reverter/forçar) · `command-menu.tsx` (⌘K) · `date-picker.tsx` · `select-dropdown.tsx` · `long-text.tsx` · `coming-soon.tsx`.

---

## 0. AJUSTE NO SIDEBAR (`components/layout/data/sidebar-data.ts`)
Hoje o nav tem: Início, Campanhas, Disparo rápido, Números, Cupons, Métricas + grupo Conta (Configurações, Ajuda). **Faltam e devem ser adicionados:** `Grupos` (/grupos), `Templates` (/templates, com sub-itens Templates / Variáveis), `Notificações` (/notificacoes — central in-app, além do sino no header). Remover stubs herdados do template não usados (apps, chats, tasks, users, help-center genérico se não servir).

---

## 1. INÍCIO / Dashboard — rota `/` (`features/dashboard`)
**Mostra (cards + overview, contrato `arquitetura.md#Observabilidade` "console do operador"):**
- KPIs do dia: pedidos na fila (profundidade), enviados hoje, entregues/não-entregues, cliques (tempo real, `metricas.md`), comissão estimada/confirmada (rotulada defasada).
- Saúde dos chips: nº conectados/aquecendo/aquecidos/caídos, saldo agregado restante hoje.
- **Idade do head-of-line** da fila, grupos descobertos (alerta), warmup em curso, cota da conta.
- Feed de notificações recentes (link → central).
**Ações:** atalhos "Nova campanha", "Disparo rápido", "Conectar número". Reusar: `ui/card`, `ui/badge`, charts (Recharts já no template no dashboard original), `ui/tabs` (Visão geral / Saúde).

## 2. CAMPANHAS — rota `/campanhas` (`features/campanhas`)
Doc: `campanha.md`, `controles.md`, `montagem-do-post.md`.
**Lista (feed/data-table):** colunas = nome, fonte (grupo de entrada / colagem), template, status agregado (✅ concluído / ⚠️ parcial / ❌ não disparou / ⏳ em andamento — legenda de `campanha.md`), grupos-alvo (contagem), cupom anexado, janela/dias, estado (ativa/pausada), criada em. Filtros facetados por status e estado.
**Ações por linha (`data-table-row-actions`):** Editar · **Pausar/Ativar** (Switch — pausa a produção de pedidos; integra com pausa automática por falha de chaves Shopee de `integracao-shopee.md`) · **Reverter** (lote por `batch_id`=`campanha_id`, `controles.md` — confirm-dialog destrutivo, mostra relatório do lote: cancelados/revogados/fora-da-janela/não-acionável) · **Forçar envio** (sobre um link específico barrado por dedup/cooldown, `controles.md`; bloqueado se há pedido original não-terminal) · Excluir.
**Criar/editar (wizard em `Sheet`/multi-step — não cabe em modal simples):**
- Passo 1 Fonte: grupo de entrada (escutado) OU **colar vários links** (textarea + relatório por linha válido/inválido/repetido/loja-não-suportada, `campanha.md`).
- Passo 2 Produto/Afiliado: resolução Shopee (3 desfechos visíveis), aviso "conta sem chaves → link genérico, sem comissão".
- Passo 3 Template + Cupom: escolher template da biblioteca + anexar cupom (biblioteca ou ad-hoc) + **prévia ao vivo** "como vai ficar no WhatsApp" (render de blocos `{{...}}`/`{{^...}}`).
- Passo 4 Preview do card: título on/off, descrição on/off, imagem `original`|`paisagem` (1200×630), cor de fundo hex.
- Passo 5 Grupos de saída: multiselect dos grupos curados (fan-out).
- Passo 6 Agendamento: janela de horário, dias da semana, intervalo entre disparos, duração de cooldown (override).
**Detalhe da campanha (`/campanhas/$id`):** log por grupo (sucesso/falha + motivo), status por pedido, botões Forçar/Reverter contextuais, reação espelhada (⌛/✅/⚠️/❌).
Reusar: `Sheet` (wizard), `form`, `command`/`select-dropdown` (multiselect grupos), `date-picker`, `confirm-dialog`, `data-table`.

## 3. DISPARO RÁPIDO — rota `/disparo` (`features/disparo`)
Doc: `disparo-rapido.md`, `controles.md`.
**Tela de composição (não data-table — é um form de envio):** textarea da mensagem crua + multiselect de grupos ad-hoc (`command`) + ETA/capacidade exposta pela orquestração ("enviando N/M") + botão Disparar. Validação submit: mensagem não-vazia + ≥1 grupo. `disparo_id` gerado no cliente (idempotency-key).
**Histórico de disparos (data-table abaixo ou aba):** colunas = trecho da msg, nº grupos, status agregado (✅ todos / ⚠️ parcial / ❌ nenhum / enviando N/M), criado em.
**Ações por linha:** **Reverter** (lote por `disparo_id`, `controles.md`) · ver detalhe por grupo (✅/❌ + grupo descoberto avisado). **Forçar NÃO se aplica** ao disparo rápido.
Reusar: `ui/textarea`, `command`, `tabs` (Compor / Histórico), `confirm-dialog`, `data-table`.

## 4. NÚMEROS / CHIPS — rota `/numeros` (`features/numeros`)
Doc: `orquestracao-chips.md`, `integracao-zap.md`.
**Lista (data-table):** colunas = label, telefone, status sessão (badge: QR-pendente/conectado/deslogado/estacionado, de `onQr`/`onOpen`/`onLoggedOut`), estado aquecimento (aquecendo/aquecido + progresso da rampa), limite diário, **saldo restante hoje**, jitter, nº de grupos atendidos, ativo/desativado.
**Ações por linha:** **Conectar via QR** (dialog com QR cru de `onQr` + polling até `onOpen`) · **Habilitar/Desabilitar** (Switch — desativado não recebe envios, `orquestracao-chips.md`) · Editar config (label, limite diário, jitter min/max, aquecimento on/off) · **Reconectar/pedir QR novo** (após `onLoggedOut`) · Curar grupos (link → tela Grupos filtrada por chip) · Excluir.
**Criar = Conectar número:** dialog "Adicionar chip" → mostra QR → ao escanear, descobre grupos (`onGroups`) → leva à curadoria.
Config da conta (em Configurações, mas relevante aqui): **fuso horário** (reset diário), **janela ativa** (horas/dia que os chips operam — alimenta o piso de cadência).
Reusar: `Dialog` (QR), `ui/badge`, `Switch`, `form`, `confirm-dialog`. QR precisa de componente novo (render do QR string — lib `qrcode.react` a adicionar).

## 5. GRUPOS — rota `/grupos` (`features/grupos`) — NOVA (entidade persistente, decisão de impl)
Doc: `orquestracao-chips.md#Setup/Discovery`, `integracao-zap.md#Discovery`.
**Lista (data-table):** colunas = nome (subject), JID, status do ciclo de vida (**descoberto / ativo / saiu / cheio / curado** — reconciliado com `onGroups`), chip(s) participante(s), chip responsável (atribuído), cobertura (coberto / descoberto-avisado / parado-por-saldo), volume médio/dia.
**Ações por linha:** **Curar** (marcar que um chip pode enviar nesse grupo — toggle por chip; multi-chip) · **Habilitar/Desabilitar** envio · ver detalhe (membros via `groupMetadata` se chip admin) · marcar curado. **Reconciliar/Re-descobrir** (re-roda discovery, ação de toolbar).
**Alertas:** grupo descoberto (sem chip participante) destacado — origem das notificações "grupo descoberto".
Reusar: `data-table`, `faceted-filter` (por status/cobertura), `Switch`, `ui/badge`, `Sheet` (detalhe + curadoria por chip).

## 6. CUPONS — rota `/cupons` (`features/cupons`)
Doc: `montagem-do-post.md#Cupom`.
**Lista (data-table):** colunas = código, tipo (R$ fixo / % percentual), valor, teto de desconto, restrição de loja (shopId), mínimo de compra, validade (início/fim), status (ativo/expirado/desabilitado).
**CRUD completo (`action-dialog` padrão users):** Criar/Editar (form com validação: teto obrigatório no %, validação de campos) · **Habilitar/Desabilitar** (Switch) · Excluir · multi-delete (bulk-actions). Filtro por tipo/status.
Reusar: `action-dialog` pattern, `form`, `date-picker` (validade), `select`, `Switch`, `confirm-dialog`, `data-table`+`bulk-actions`.

## 7. TEMPLATES — rota `/templates` (`features/templates`) — NOVA
Doc: `montagem-do-post.md#Template/Variáveis/Prévia`.
**7a. Templates (data-table):** colunas = nome, versão (`template_version`), modo (card / mídia), usado por N campanhas, atualizado em. CRUD + habilitar/desabilitar.
**Editor de template (`Sheet` grande ou rota `/templates/$id`):** editor de texto com tags do sistema (`$nome_produto`, `$preco`, `$preco_com_cupom`, `$cupom`, `$link_cupom`, `$link_produto`) + `$variáveis` do usuário + **blocos condicionais** `{{tag}}...{{/tag}}` e `{{^tag}}...{{/tag}}`. **Validação ao salvar:** bloco não-balanceado é rejeitado (parse/validação no editor — só template válido grava). **Painel de prévia ao vivo** lado a lado ("como vai ficar no WhatsApp" — render de formatação WhatsApp `*`/`_`/`~`/`` ` ``/`>` + blocos resolvidos com produto/cupom de exemplo). Controles do preview de card: título/descrição on/off, imagem original/paisagem, cor de fundo.
**7b. Variáveis (sub-aba, data-table):** colunas = `$slug`, nº de valores, exemplo. CRUD; cada variável = lista de valores alternados (um sorteado por post). `$variável` sem valor → vazio.
Reusar: `tabs` (Templates / Variáveis), `Sheet` ou rota dedicada, `textarea` (editor — idealmente com highlight; lib a avaliar), `card` (painel prévia), `form`, `data-table`. Editor com prévia ao vivo é o componente novo mais pesado.

## 8. MÉTRICAS — rota `/metricas` (`features/metricas`)
Doc: `metricas.md`, `integracao-shopee.md#Comissão`, `roteador-de-convite.md`.
**Mostra (dashboards rotulados por confiabilidade da fonte):**
- Por campanha e por grupo: cliques (tempo real, firme), conversões/comissão estimada×confirmada (defasada D+1), entregas, **funil** envio→clique→conversão (detecta grupo morto pelo clique).
- **Leitores distintos** + ranking de membros engajados (por LID pseudônimo) — rotulado "piso de alcance, parcial, nunca %".
- Captação: cliques de convite por link/origem; **"clique sem grupo elegível"** (capacidade esgotada).
- Conta sem chaves Shopee: funil **para no clique**, fronteira explícita. Balde "fora da plataforma / não atribuído".
**Ações:** seletor de janela (date-range, ≤90 dias), filtro por campanha/grupo, toggle estimada/confirmada. Read-only (métricas não decide nada).
Reusar: `card`, charts (Recharts), `date-picker`/range, `tabs`, `ui/badge` (labels de confiabilidade), `data-table` (detalhe por grupo).

## 9. NOTIFICAÇÕES — central in-app, rota `/notificacoes` (`features/notificacoes`) — NOVA
Doc: vários "avisa o usuário" — `arquitetura.md`, `orquestracao-chips.md` (grupo descoberto, chip caiu/banido, despacho incerto), `integracao-shopee.md` (chaves Shopee falharam → reconecte), `controles.md` (reverter parcial), `campanha.md` (resolução indisponível).
**Mostra (lista/feed + sino no header):** notificações tipadas: grupo descoberto · chip caído/banido/estacionado · despacho incerto (provavelmente entregue) · chaves Shopee inválidas (campanha pausada) · reversão parcial (relatório do lote) · resolução de produto indisponível · cota próxima · QR expirado. Cada uma com severidade (info/aviso/erro), timestamp, link para a entidade afetada, lida/não-lida.
**Ações:** marcar lida/todas lidas, filtrar por tipo/severidade, ação contextual (ex.: "reconectar chaves" → Configurações; "ver grupo descoberto" → Grupos). Badge de contagem no header (reusar `header.tsx` + adicionar sino).
Reusar: `scroll-area`, `card`/lista, `ui/badge`, `tabs`/`faceted-filter`, `Sheet` (painel lateral do sino) ou rota dedicada. Sistema novo (não há no template) — adicionar `notifications-provider` + store (`src/stores`).

## 10. ROTEADOR DE CONVITE — rota `/convites` (`features/convites`) — NOVA (captação)
Doc: `roteador-de-convite.md`.
**Lista (data-table):** colunas = nome do link, URL estável (domínio próprio), nº de grupos do link, cliques (captação), cliques sem grupo elegível, status. CRUD: criar link → selecionar conjunto de grupos de destino (multiselect); editar conjunto; habilitar/desabilitar; excluir. Critério "melhor grupo" = menos cheio (config).
Reusar: `data-table`, `command`/multiselect grupos, `form`, `Switch`, copy-to-clipboard da URL.

## 11. CONFIGURAÇÕES — rota `/settings/*` (`features/settings`, já existe)
Doc: transversal. Reaproveitar as sub-rotas do template (`route.tsx` com nav lateral). Telas:
- **Conta/Geral** (`/settings/account`): **fuso horário** (reset diário dos limites de chip), **janela ativa** (horas/dia de operação dos chips → piso de cadência), duração de cooldown padrão da conta, teto de pedidos/dia (cota).
- **Chaves Shopee** (`/settings/shopee` — NOVA sub-rota): cadastrar/editar AppId+Secret da conta, estado do ciclo de vida das chaves (**ativa / inválida / revogada / sem-acesso**, de `integracao-shopee.md`), health-check ("reconectar suas chaves"), aviso de degradação. Secret tratado como recuperável/cifrado (envelope encryption — backend; UI só write-only + estado).
- **Aparência** (`/settings/appearance`) e **Exibição** (`/settings/display`): manter do template (tema default, sem decisão de cor agora).
- **Notificações** (`/settings/notifications`): preferências de quais avisos mostrar (liga/desliga por tipo).
Reusar: `form`, `tabs`/nav lateral existente, `Switch`, `select` (fuso), `input` (chaves), `ui/badge` (estado das chaves), `alert` (degradação).

---

## Resumo do mapa doc → tela
| Doc | Tela(s) |
|---|---|
| arquitetura.md | Início (observabilidade), transversal |
| campanha.md | Campanhas (feed+wizard+detalhe+log) |
| disparo-rapido.md | Disparo rápido (compor+histórico) |
| orquestracao-chips.md | Números/Chips + Grupos (atribuição/cobertura) + config conta |
| fila-de-envios.md | Início (profundidade/head-of-line), estados nos detalhes |
| ingestao.md | Reações ⌛/✅/⚠️/❌ no log da Campanha (sem tela própria) |
| integracao-shopee.md | Settings→Chaves Shopee + Métricas (comissão) + resolução na Campanha |
| montagem-do-post.md | Templates (editor+prévia) + Variáveis + Cupons + preview-card na Campanha |
| integracao-zap.md | Números (QR/sessão/status) |
| metricas.md | Métricas |
| controles.md | Botões Forçar/Reverter em Campanhas e Disparo rápido |
| roteador-de-convite.md | Convites (captação) |
| (vários "avisa o usuário") | Notificações (central + sino) |


## Decisões de impl tomadas
- O template satnaing já foi scaffolded em /Users/felipe/Repos/divulga-ui com stubs vazios para campanhas/disparo/cupons/metricas/numeros e o sidebar em PT-BR; o inventário REUSA esses slots em vez de criar do zero.
- Padrão CRUD canônico = copiar features/tasks (mutate-drawer/Sheet para forms grandes) e features/users (action-dialog para forms simples). Cupons e Variáveis usam action-dialog; Campanha usa wizard em Sheet multi-step; Template usa editor em rota/Sheet dedicada.
- Habilitar/desabilitar = Switch na coluna da data-table + ação na row-action, sem modal próprio (vale para chips, cupons, templates, grupos, convites, campanhas-pausar).
- Reverter e Forçar (controles.md) entram como ações de linha/contextuais nas telas de Campanhas e Disparo rápido (não como módulo separado), usando confirm-dialog destrutivo + relatório de lote.
- Grupos vira ENTIDADE persistente com tela própria /grupos (ciclo de vida descoberto/ativo/saiu/cheio/curado), reconciliada com onGroups — conforme decisão de impl do escopo travado.
- Notificações vira sistema in-app novo: central em /notificacoes + sino no header.tsx + notifications-provider/store em src/stores (não existe no template).
- Adicionei 4 rotas/telas NÃO presentes no sidebar atual: Grupos, Templates(+Variáveis), Notificações, Convites — além de sub-rota Settings→Chaves Shopee.
- Editor de template com prévia ao vivo (render de blocos {{...}}/{{^...}} + formatação WhatsApp) é o componente custom mais pesado; precisa de lib de editor/highlight a avaliar.
- QR de conexão de chip precisa de lib nova (qrcode.react) para renderizar o QR cru do onQr; dialog com polling até onOpen.
- Settings reaproveita as sub-rotas existentes do template (account/appearance/display/notifications) e adiciona Chaves Shopee; sem decisão de cor/tema (default do template).
- Sem login/onboarding/billing: o grupo (auth) do template fica fora do nav; o app abre direto no dashboard autenticado implícito (conta_id único).
- Disparo rápido NÃO é data-table de CRUD — é form de composição (textarea+multiselect) com histórico em aba; Forçar não se aplica a ele (só Reverter).
## Dependências
- Frente de modelo de dados/schemas (zod em data/schema.ts por entidade): campanha, pedido, chip, grupo, cupom, template, variável, notificação, convite, chaves-shopee — define as colunas das data-tables e os forms.
- Frente de API/contratos backend: a UI consome o feedback terminal (entregue/não_entregue), status agregado da campanha, ETA da orquestração, saldo diário dos chips, profundidade da fila, estado das chaves Shopee, eventos de QR/onGroups/onReceipts — todos vindos das camadas de domínio (campanha, chips, fila, transporte).
- Frente de mocks WhatsApp/Shopee: para rodar 100% local, as telas de Números (QR/sessão) e Métricas (comissão) dependem de transporte e Shopee mockáveis.
- Frente de notificações (backend): os eventos 'avisa o usuário' precisam ser emitidos pelas camadas (chip caiu, grupo descoberto, chaves falharam, despacho incerto, reversão parcial) para a central consumir.
- TanStack Query como camada de fetch/cache (já no template) — define hooks por entidade.
- Lib de QR (qrcode.react) e possível lib de editor de template com highlight — adicionar ao package.json.
- Frente de roteamento: registrar as novas rotas em src/routes/_authenticated (grupos, templates, notificacoes, convites, settings/shopee) e atualizar routeTree.gen.ts via TanStack Router.
## Riscos
- Editor de template com prévia ao vivo fiel ao WhatsApp (blocos condicionais {{...}}/{{^...}} + formatação + render de card 1200×630) é complexo e pode virar gargalo; risco de divergência entre a prévia da UI e a render real da montagem-do-post (precisa compartilhar o mesmo renderer).
- Campanha tem muitos passos (fonte→produto→template→preview→grupos→agendamento); um wizard em Sheet pode ficar pesado — risco de UX confusa se não for bem segmentado; avaliar rota dedicada /campanhas/nova em vez de Sheet.
- Status agregado da campanha (⏳ em andamento até todos os pedidos atingirem terminal, sem fechar cedo) e estado de grupo descoberto (espera indefinida) exigem polling/realtime; risco de UI mostrar estado obsoleto sem WebSocket/refetch adequado.
- Tela de Grupos depende de reconciliação com discovery do transporte (membership é snapshot, sem hook contínuo groups.update — gap explícito em integracao-zap.md); risco de a UI mostrar membership desatualizada.
- Conexão de chip via QR exige fluxo realtime (onQr→onOpen) — polling simples pode dar má experiência; o QR expira e precisa de re-emissão.
- Métricas mistura fontes com confiabilidades diferentes (clique firme / comissão defasada / recibo piso); risco de o usuário interpretar mal se os rótulos não forem muito explícitos (nunca % de leitura, nunca identidade real — limites de metricas.md).
- Saldo diário, piso de cadência e estado de aquecimento são derivados de regras de backend; a UI só exibe — risco de inconsistência se a frente de chips ainda não expõe esses números.
- O template traz features herdadas (apps, chats, tasks, users, help-center, fluxo Clerk auth) que precisam ser removidas/limpas para não vazar conceitos alheios ao produto sem login.
- Chaves Shopee na UI: cuidado para a tela ser write-only e nunca exibir/logar o appSecret (envelope encryption é backend); risco de vazamento se mal implementado.