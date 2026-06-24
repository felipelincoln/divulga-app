# Ciclo de vida / CRUD transversal — plano de implementação

## 0. Princípios transversais (derivados dos docs)

Os docs já estabelecem 5 invariantes que governam TODA semântica de desabilitar/excluir. Eles são a espinha dorsal deste plano:

1. **Sem descarte automático / nada se perde calado** (arquitetura "Garantias", fila "Estado terminal", campanha "Agendamento"): nenhuma ação de CRUD pode *sumir* com pedido em voo. O que está na fila só sai por **entrega** ou **cancelamento do producer**. Logo, **excluir/desabilitar entidade NUNCA dropa pedido pendente em silêncio** — ou deixa o em-voo seguir até terminal, ou aciona `cancel`/Reverter explícito.
2. **Cancel = compare-and-set sobre `pendente`** (fila "Cancelamento"): só pega pedido visível/fora de lease. Pedido já despachado/em-lease segue seu desfecho (ack/nack). Toda exclusão que precise parar pedidos reusa ESSE contrato (producer→fila `cancel` por `id_pedido`/`batch_id`), nunca um delete direto na fila.
3. **Tombstone durável** (fila, arquitetura): cancelado/terminal sobrevive ao replay. Exclusão de entidade não pode "ressuscitar" via outbox.
4. **Versionamento/snapshot do que já viajou** (montagem "Determinismo por pedido", arquitetura contrato do pedido): o `post` e o `template_version` são **anexados ao pedido** na produção. Editar/excluir template, cupom, variável ou CTA **não altera pedido já produzido** — o conteúdo já foi materializado. Isso resolve quase todo o dilema "excluir em uso".
5. **Append-only onde há atribuição histórica** (shopee `subId`/mapa grupo, métricas "órfão não-atribuído"): IDs usados em relatório (grupo→subId2, conversionId→grupo) **nunca são reusados**. Exclusão de grupo/campanha **não pode invalidar relatório atrasado (≤90d)**.

**Decisão central de semântica (preenchendo lacuna dos docs):** adoto o par **DESABILITAR (soft, reversível, sem efeito retroativo no em-voo) vs. EXCLUIR (tombstone lógico, idempotente, drena o em-voo pelo contrato — nunca hard-delete físico enquanto houver pedido/relatório referenciando)**. Não há `DELETE` físico de linha enquanto houver referência viva (pedido pendente, despacho gravado, relatório ≤90d). Exclusão é **arquivamento + tombstone**; a linha física só é coletada quando todas as referências viram terminais e saem da janela de retenção.

---

## 1. Estados canônicos (modelo de vida comum a toda entidade)

Toda entidade CRUD ganha uma máquina de estados com 4 estados de vida + transições. Padroniza a UI (habilitar/desabilitar/excluir/reativar) e o backend.

```
              criar
                │
                ▼
          ┌──────────┐  desabilitar   ┌──────────────┐
          │  ATIVO   │ ─────────────► │ DESABILITADO │
          │(habilitado)│ ◄──────────── │  (pausado)   │
          └────┬─────┘   reabilitar    └──────┬───────┘
               │ excluir                       │ excluir
               ▼                               ▼
          ┌──────────────────────────────────────┐
          │  ARQUIVADO (tombstone lógico)         │
          │  invisível no CRUD; referências       │
          │  históricas resolvem; em-voo drena    │
          └────────────────┬─────────────────────┘
                           │ todas referências terminais
                           │ + fora da janela de retenção
                           ▼
                    [coleta física] (job, não ação do usuário)
```

- **ATIVO**: opera normalmente.
- **DESABILITADO**: para de *produzir/participar de NOVO trabalho*; **não toca o em-voo** (reversível, semântica idêntica a "chip desativado: não recebe envios" — orquestracao-chips). Padrão para "pausar".
- **ARQUIVADO**: removido do CRUD (não aparece em listas, não pode ser anexado/atribuído de novo). Referências históricas (pedido com snapshot, relatório, mapa subId) continuam resolvendo. É o "excluir" do usuário.
- **Reativar**: ARQUIVADO→ATIVO é permitido enquanto a linha física existe (antes da coleta), com a ressalva de unicidade (ver riscos). DESABILITADO→ATIVO sempre.

Campos comuns por entidade: `estado ∈ {ativo, desabilitado, arquivado}`, `arquivado_em`, `desabilitado_em`, `conta_id`. Toda query de uso operacional filtra `estado = ativo` (ou `≠ arquivado` conforme o caso).

---

## 2. Semântica POR ENTIDADE

Para cada entidade defino: **o que DESABILITAR faz**, **o que EXCLUIR faz**, e **o efeito sobre o EM-VOO** (pedidos na fila / despachos gravados / relatório).

### 2.1 CHIP / número (orquestracao-chips, integracao-zap)
Já decidido nos docs ("ativar/desativar: chip desativado não recebe envios").
- **DESABILITAR**: sai do pool de atribuição; **não puxa novos pedidos**. Emite o **evento de invalidação** ("cobertura de G mudou") para os grupos que ele atendia → recálculo incremental, failover dos pedidos **ainda não despachados** para outro chip do grupo. O lease ativo **não é encurtado** (orquestracao "invalidação nunca encurta lease ativo"): termina o pedido em curso, depois solta. Pedidos **já despachados por ele** ficam **presos a ele** (reenvio só pelo mesmo número) — se desabilitado mas socket vivo, ainda pode retentar o preso; se também desconectado, cai no reaper de número morto (`send_chamado` → incerto/entregue vs. reabre p/ failover). Saldo/aquecimento **preservados** (reversível).
- **EXCLUIR**: desconecta o socket (descarta a cred cifrada, igual `onLoggedOut` — integracao-zap "descarta cred"), tira do pool definitivamente. Grupos que ele cobria sozinho viram **descobertos** → **avisa o usuário** (notificação). Pedidos presos a ele que ainda não chamaram `send` reabrem p/ failover; presos pós-`send` → reaper fecha incerto/entregue. **Mapa de despacho `id_pedido↔messageId↔batch_id` é preservado** (tombstone) porque Controles/Reverter ainda pode precisar do `messageId` e métricas da atribuição. Curadoria de grupos do chip é arquivada junto.
- **EM-VOO**: failover dos não-despachados; presos seguem regra do reaper. **Nunca** duplica (messageId determinístico).

### 2.2 GRUPO (entidade nova — decisão de impl do escopo)
Grupo vira entidade com ciclo `descoberto / ativo / saiu / cheio / curado` reconciliada com o discovery (`onGroups`). Ciclo de **curadoria/operação** ortogonal ao ciclo de **membership** (este último é dirigido pelo transporte, não pelo usuário).
- **DESABILITAR (descurar/pausar grupo)**: o grupo deixa de ser alvo de **nova** atribuição/produção — campanhas que o listam não fazem fan-out para ele em produções futuras; nenhum chip o atende. Pedidos **já na raia dele** ficam `aguardando_cobertura` (espera indefinida) — **não viram não_entregue automaticamente** (regra "sem descarte"). Decisão: a UI deve **avisar** que há N pedidos pendentes naquele grupo e oferecer "Reverter/cancelar esses pedidos" como ação explícita (não automática).
- **EXCLUIR (remover grupo)**: arquiva a entidade-grupo; tira de todas as curadorias de chip e de todas as listas de saída de campanha (ver efeito cascata 3.x). Os pedidos pendentes na raia dele **não somem**: a decisão coerente com os docs é **não-cancelar automático**; em vez disso, a exclusão **dispara o aviso + cancel em lote opcional**. Se o usuário confirma "excluir e cancelar pendentes", aciona o producer dono de cada pedido (`cancel(id_pedido)`) → `não_entregue` motivo "grupo removido". **`subId2`=grupo é append-only** (shopee): o mapeamento subId→grupo **nunca** é apagado, mesmo com grupo arquivado, para relatório atrasado (≤90d) resolver. Idem mapa `(campanhaId,grupoId)` de conversão (imutável). Roteador de convite: links que apontam para o grupo o removem do conjunto e re-roteiam (grupo arquivado vira inelegível).
- **EM-VOO**: cooldown a montante — reserva-tentativa do grupo descoberto fica de pé; resolve por entrega (se recoberto) ou pelo cancel (libera). Coerente com campanha "grupo descoberto".

### 2.3 CAMPANHA (campanha, controles)
- **DESABILITAR (pausar)**: **para de produzir novos pedidos** (não resolve link novo, não faz fan-out). Pedidos **já depositados na fila seguem normalmente** até terminal — pausar campanha **não** cancela o que já está na fila (coerente com "sem descarte" + cancel é ação separada). O cooldown (estado de conta) permanece. Link que chega no grupo de entrada enquanto pausada: registra no log como "campanha pausada — não produziu" (motivo ❌), sem perder a reação ⌛→❌. Reabilitar volta a produzir.
- **EXCLUIR**: arquiva a campanha. Decisão coerente com Reverter: excluir **não** apaga retroativamente o que já saiu (isso é o botão **Reverter**, ação separada e explícita). A exclusão **para a produção** (como desabilitar) e a UI **oferece "Reverter o lote desta campanha"** (cancel pendentes por `batch_id`=`campanha_id` + revoke enviados best-effort) como passo opcional. `campanha_id` é **preservado** (tombstone) porque viaja em `batch_id` de pedidos, no mapa de despacho, em `subId1`, e no relatório de comissão/clique (≤90d) — **nunca** reusado/apagado. Cupons/templates/CTA anexados são **desanexados** (a biblioteca deles é por-conta, sobrevive).
- **EM-VOO**: pendentes seguem ou são cancelados via Reverter (escolha do usuário); despachados seguem desfecho; o **status agregado** da campanha (✅/⚠️/❌) congela no último apurado.

### 2.4 DISPARO RÁPIDO (disparo-rapido, controles)
Não é entidade CRUD persistente "editável" — é um **evento de ação** (um submit). Mas tem ciclo via `disparo_id`.
- **DESABILITAR**: não se aplica (não há entidade durável a pausar). Um disparo em andamento só tem **Reverter**.
- **EXCLUIR = Reverter** por `disparo_id` (controles): cancel pendentes (`batch_id`=`disparo_id` → `não_entregue`) + revoke enviados best-effort. **Forçar não se aplica** (disparo-rapido explícito). `disparo_id` preservado (tombstone, idempotente por batch).
- **EM-VOO**: idem campanha — cancel só pega pendente; em-voo-sem-ack vira "revogar-ao-confirmar" (controles).

### 2.5 CUPOM (montagem-do-post "Cupom: biblioteca manual por-tenant")
Biblioteca por-tenant, tem `status` próprio + validade já nos docs.
- **DESABILITAR**: some das **escolhas** de novas campanhas e não é mais **aplicado** em produções futuras. Campanhas que o referenciam continuam existindo mas, na próxima produção, a montagem **trata como cupom inaplicável** → divulga **sem cupom** (regra "cupom morto não entra", já no doc). Não quebra a campanha.
- **EXCLUIR**: arquiva da biblioteca. **Pedido já produzido tem o cupom embutido no `post`** (snapshot) — **não muda** (princípio 4). Campanhas que o tinham anexado passam a produzir sem cupom (igual desabilitar). Cupom ad-hoc (digitado no momento) nunca foi entidade — irrelevante.
- **EM-VOO**: zero efeito (post já renderizado é literal).

### 2.6 TEMPLATE (montagem-do-post — versionado, `template_version` viaja)
- **DESABILITAR**: indisponível para **novas** campanhas escolherem; campanhas que já o usam seguem (a referência é à versão). 
- **EDITAR**: **gera nova `template_version`** (já versionado no doc). Pedidos antigos guardam a versão antiga (rastreável). Validação de balanceamento de bloco no save (já no doc) é pré-condição: só template válido grava.
- **EXCLUIR**: arquiva. **`template_version` já gravado em pedidos/log é preservado** (rastreabilidade — montagem "Garantias: template_version permite rastrear o que foi enviado"). Campanha que apontava para um template arquivado: ao **produzir**, precisa de um template válido — decisão: produção **bloqueia com motivo "template removido"** (❌ no log) OU usa um **template default da conta**. Escolho **bloquear + notificar** (coerente com shopee "nunca degrada em silêncio onde o usuário perde algo") — não inventa template.
- **EM-VOO**: zero (post snapshot).

### 2.7 VARIÁVEIS / `$slug` (montagem-do-post "Variáveis")
- **DESABILITAR/ESVAZIAR**: `$variável` sem valor **resolve em vazio** (já no doc — "lista esvaziada resolve em vazio; sorteio nunca falha"). Logo desabilitar = mesma coisa que esvaziar: tags ficam vazias em produções futuras.
- **EXCLUIR**: arquiva o slug. Tag desconhecida em template → sai vazia (regra do doc). Pedidos antigos já têm o valor sorteado embutido no post (snapshot). **Zero efeito no em-voo.**

### 2.8 CTA / variáveis de sistema (parte da montagem; CTA = blocos/textos do template)
CTA na prática é conteúdo de template/variável → herda 2.6/2.7. Variáveis de **sistema** (`$nome_produto`, `$preco`...) **não são CRUD** (fixas) — só as do usuário. Sem semântica de exclusão própria.

### 2.9 CHAVES SHOPEE da conta (integracao-shopee "ciclo de vida das chaves")
Já têm ciclo `{ativa, inválida, revogada, sem-acesso}` dirigido por health-check.
- **DESABILITAR/REMOVER chaves**: a conta volta ao **link genérico** (default sem chaves). Coerente com o doc: perder acesso *em operação* (era ativa) = **pausa campanha + notifica**; remover deliberadamente = volta a genérico. **Decisão**: remoção deliberada pelo usuário = trata como volta-a-genérico **sem pausar** (foi escolha explícita), apenas notifica "agora você posta sem afiliado/comissão". O **secret cifrado** é apagado do KMS/Vault.
- **EM-VOO**: links de afiliado já gerados e cacheados/embutidos em posts **seguem** (já no wire). O **mapa subId→grupo** e o cache de links são append-only/preservados para reconciliação de comissão atrasada (≤90d).

### 2.10 LINKS DE CONVITE (roteador-de-convite)
Entidade CRUD: "criar quantos quiser, cada um com seu conjunto de grupos".
- **DESABILITAR**: o link para de rotear — clicante cai na **página de espera/aviso** (mesmo destino de "sem grupo elegível", já no doc). Endereço estável preservado.
- **EXCLUIR**: arquiva; o endereço passa a responder página de aviso/expirado. **Cliques históricos de captação preservados** (métricas append-only, "órfão = não-atribuído nunca descartado"). Grupos do conjunto não são afetados (a relação some).
- **EM-VOO**: não há "pedido" — é redirect ao vivo. Reserva otimista por clique é efêmera.

### 2.11 CONTA / workspace
Single-workspace, sem auth agora (escopo travado). Não há CRUD de conta. `conta_id` implícito atravessa tudo. Sem semântica de exclusão nesta fase.

---

## 3. Efeitos em cascata (relações entre entidades)

Defino o que acontece com as **relações** quando um lado some:
- **Campanha → cupom/template/variável (anexo)**: anexo guarda **referência**, mas a **produção materializa snapshot** no post. Excluir o anexado → produções futuras degradam (sem cupom / bloqueia template / tag vazia); produções passadas intactas.
- **Campanha → grupos de saída**: grupo arquivado some da lista de saída (não faz fan-out futuro). Pendentes na raia tratados por 2.2.
- **Chip → grupos (curadoria)**: excluir chip → grupos podem virar descobertos → notificação. Excluir grupo → some da curadoria de todo chip.
- **Grupo → subId/relatório**: **append-only, nunca cascateia delete** (shopee/métricas).
- **Reconciliação com discovery**: o ciclo de membership do grupo (`saiu`/`cheio`) é dirigido por `onGroups`/erro de send/`groupMetadata`, **não** pelo CRUD do usuário — o usuário cura (`curado`), o transporte reconcilia membership. Os dois coexistem na entidade-grupo.

---

## 4. Notificações geradas por ações de ciclo de vida (sistema de notificações in-app)
Cada transição que deixa em-voo "pendurado" **avisa** (escopo: sistema de notificação coerente). Eventos:
- chip excluído/caído → grupo(s) descoberto(s);
- grupo excluído com N pedidos pendentes → "N envios pendentes neste grupo; reverter?";
- template removido em uso → produção bloqueada;
- chaves shopee perderam acesso em operação → "reconecte suas chaves" + campanha pausada;
- Reverter com itens "fora da janela"/"não acionável" → relatório do lote;
- despacho_incerto (reaper) → sinaliza ao usuário.
Reusa os "avisa o usuário" já espalhados pelos docs, consolidados num feed in-app + estado lido/não-lido (entidade Notificação com seu próprio CRUD-light: marcar lida, dispensar).

---

## 5. Idempotência e crash-safety das ações de CRUD
- Toda ação destrutiva (excluir, desabilitar, Reverter) é **idempotente** (re-clique/replay = no-op), espelhando "Reverter idempotente por batch_id" e "depósito idempotente por id_pedido".
- Exclusão escreve **tombstone** antes de coletar; coleta física é **job assíncrono** condicionado a "nenhuma referência viva + fora da janela de retenção (≤90d p/ relatório)".
- Transições de estado de entidade num **outbox** quando disparam efeitos externos (cancel na fila, revoke no transporte, descarte de cred), com relay at-least-once.

## Decisões de impl tomadas
- Modelo de vida comum a TODA entidade: estado ∈ {ativo, desabilitado, arquivado} + carimbos. DESABILITAR = soft/reversível, NÃO toca o em-voo (espelha 'chip desativado não recebe envios'). EXCLUIR = arquivamento + tombstone lógico, NUNCA hard-delete físico enquanto houver pedido pendente, despacho gravado ou relatório ≤90d referenciando.
- Coleta física da linha é um JOB assíncrono (não ação do usuário), condicionado a 'zero referências vivas + fora da janela de retenção de 90d'. Reativar (arquivado→ativo) é permitido enquanto a linha física existe.
- Princípio do snapshot resolve 'excluir/editar em uso' para template/cupom/variável/CTA: post e template_version são materializados no pedido na produção; editar gera nova template_version; excluir só afeta PRODUÇÕES FUTURAS, nunca pedidos já produzidos (zero efeito no em-voo).
- Excluir entidade NÃO cancela pedidos em-voo automaticamente (regra 'sem descarte automático/nada se perde calado'). Em vez disso: a exclusão dispara NOTIFICAÇÃO + oferece ação explícita 'Reverter/cancelar pendentes' (cancel por id_pedido/batch_id via producer→fila). Cancelamento automático seria violação do contrato dos docs.
- GRUPO como entidade com DOIS ciclos ortogonais: ciclo de CURADORIA/operação (ativo/desabilitado/arquivado — dirigido pelo usuário) e ciclo de MEMBERSHIP (descoberto/saiu/cheio — dirigido pelo discovery/onGroups/erro de send do transporte). Os dois coexistem e se reconciliam.
- IDs com atribuição histórica são append-only e nunca cascateiam delete: subId2=grupo, mapa (campanhaId,grupoId) de conversão, campanha_id/disparo_id em batch_id, mapa id_pedido↔messageId. Garante relatório atrasado (Shopee ≤90d) e Reverter/revoke pós-arquivamento.
- Template removido em uso por campanha: produção futura BLOQUEIA com motivo '❌ template removido' + notifica (não inventa template default em silêncio) — coerente com 'shopee nunca degrada onde o usuário perde algo'.
- Cupom/variável removidos/esvaziados: degradam graciosamente em produção futura (divulga sem cupom; tag vazia) reusando regras já nos docs ('cupom morto não entra', 'variável sem valor resolve vazio'). Não bloqueia.
- Remoção DELIBERADA de chaves Shopee = volta a link genérico SEM pausar (foi escolha do usuário), só notifica perda de comissão — distinto de 'perdeu acesso em operação' (era ativa→falhou = pausa+notifica, regra do doc). Secret apagado do KMS.
- Disparo rápido NÃO é entidade CRUD editável (é evento por disparo_id); seu único 'excluir' é Reverter; Forçar não se aplica (já no doc).
- Sistema de notificações in-app é entidade própria (CRUD-light: marcar lida/dispensar) que consolida todos os 'avisa o usuário' dos docs disparados por transições de ciclo de vida.
- Toda ação destrutiva é idempotente (re-clique/replay = no-op) e crash-safe via outbox+relay at-least-once quando dispara efeito externo (cancel na fila, revoke no transporte, descarte de cred cifrada).
## Dependências
- FILA DE ENVIOS: contrato producer→fila cancel(id_pedido)/cancel-por-batch_id + tombstone durável + transição pendente→cancelado→não_entregue. Toda exclusão que precise parar em-voo depende deste contrato (nunca delete direto na fila).
- CONTROLES: a ação 'Reverter' (cancel pendentes por batch_id + revoke enviados best-effort + 'revogar-ao-confirmar' para em-voo-sem-ack) é o mecanismo que exclusão de campanha/grupo/disparo reusa. CRUD não reimplementa revogação.
- ORQUESTRAÇÃO DE CHIPS: evento de invalidação de atribuição/cobertura, reaper de número morto (send_chamado → incerto vs. reabre-failover), saldo/aquecimento, lease (não-encurta-ativo). Desabilitar/excluir chip e grupo dependem disto.
- MONTAGEM DO POST: versionamento de template (template_version), snapshot do post no pedido, regras de degradação (cupom morto, variável vazia, tag desconhecida). Base do princípio 'editar/excluir em uso não muda o já-produzido'.
- INTEGRAÇÃO SHOPEE: ciclo de vida das chaves da conta {ativa,inválida,revogada,sem-acesso}, mapa append-only subId2→grupo, imutabilidade de (campanhaId,grupoId), cache de links. CRUD de chaves e exclusão de grupo dependem.
- INTEGRAÇÃO ZAP: descarte de cred cifrada (onLoggedOut), discovery (onGroups) para reconciliar membership do grupo, revoke best-effort por messageId, leases. Exclusão de chip e ciclo de membership do grupo dependem.
- MÉTRICAS: retenção ≤90d e 'órfão = não-atribuído nunca descartado' definem a janela em que IDs não podem ser coletados fisicamente. Condiciona a coleta física pós-arquivamento.
- CAMPANHA: cooldown como estado de CONTA (não da campanha), reserva-tentativa de pé em grupo descoberto, batch_id=campanha_id, status agregado ✅/⚠️/❌. Define o que pausar/excluir campanha NÃO pode quebrar.
- ROTEADOR DE CONVITE: links de convite como entidade CRUD (cada um com seu conjunto de grupos), página de espera/aviso como destino de link desabilitado, cliques de captação append-only.
- FRENTE de schema/persistência (a definir): precisa do padrão de coluna estado+carimbos+tombstone, outbox/relay genérico, e job de coleta física — provavelmente compartilhado com a frente de modelagem de dados.
- FRENTE de UI (shadcn-admin): telas de listagem com filtro por estado, ações habilitar/desabilitar/excluir/reativar, diálogos de confirmação que oferecem 'cancelar pendentes', e o feed de notificações.
## Riscos
- UNICIDADE vs. tombstone: arquivar não libera nomes/labels/slugs únicos (ex.: label de chip, $slug de variável, código de cupom). Reativar um arquivado pode colidir com um novo criado com mesmo nome. Decidir: unicidade só entre não-arquivados + sufixo ao reativar, OU bloquear criação de nome igual a arquivado vivo. Não está nos docs.
- Janela de retenção de 90d (Shopee) prende a coleta física de QUASE tudo que tem grupo/campanha — o 'arquivado' pode acumular muito. Risco de crescimento de tabela; precisa de política de coleta e talvez compactação do snapshot.
- Ação 'excluir grupo + cancelar pendentes' atravessa MÚLTIPLOS producers (cada pedido pendente pode ser de campanha OU disparo diferente). O cancel é por id_pedido/batch_id no producer dono — exclusão de grupo precisa fan-out de cancels para vários batches, sem violar idempotência. Coordenação não-trivial.
- Race desabilitar-chip vs. lease ativo: 'invalidação não encurta lease' significa que um chip recém-desabilitado ainda envia o pedido em curso. UI pode dar impressão de 'parou já' enquanto ainda sai 1 envio. Precisa refletir 'desabilitando (drenando)' como estado transitório honesto.
- Template removido bloqueando produção pode travar uma campanha silenciosamente se o usuário não vir a notificação — risco de campanha 'morta' sem envio. Mitigar com notificação proeminente + estado visível da campanha 'bloqueada: template removido'.
- Excluir campanha vs. Reverter: usuário pode esperar que 'excluir' apague o que saiu (não apaga — isso é Reverter). Risco de expectativa. UI deve deixar explícito que excluir só para produção e oferecer Reverter como passo separado.
- Reativar entidade arquivada cujo efeito externo já foi disparado (ex.: cred de chip já descartada, secret de chave já apagado do KMS): reativação NÃO é simétrica — exige re-conectar QR / re-cadastrar chaves. 'Reativar' aqui é re-habilitar a casca, não ressuscitar o secret. Deixar claro na UI.
- Cooldown é estado de CONTA: excluir uma campanha NÃO libera as reservas de cooldown que ela criou (outro caminho pode tê-las). Coerente, mas pode confundir ('exclui a campanha e o produto continua em cooldown'). Documentar para a UI.
- Coleta física precisa garantir que nenhum replay de outbox/relay re-deposite pedido referenciando entidade já coletada — o tombstone do pedido cobre, mas a coleta da ENTIDADE deve esperar drenar o outbox do producer também, não só os pedidos terminais.