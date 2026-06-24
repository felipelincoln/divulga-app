Vou sintetizar a auditoria. Como o material já está todo nos resumos e na lista de 66 gaps, vou processar, deduplicar e produzir o relatório diretamente.

Deduplicação principal identificada:
- **messageId determinístico não validado e2e**: reportado em arquitetura.md e orquestracao-chips.md → 1 entrada
- **Notificação quota_proxima nunca emitida**: arquitetura.md e integracao-shopee.md → 1 entrada
- **Circuit breaker + fallback central**: integracao-shopee.md (e o quota-proxima relacionado) → consolido quota-proxima numa só
- **Gating de janela quebrado**: arquitetura.md (gap "código morto") e fila-de-envios.md ("janela nunca enforced") são o MESMO bug raiz → 1 entrada, + o subgap "tickGating não re-verifica fim da janela" fica como nota
- **Reserva-antes-commit dropa mensagem** (ingestao): dois gaps (crash; e msg antes da campanha existir) têm a mesma raiz → consolido em 1 com 2 cenários
- **janelaEm=now**: aparece em metricas.md (atribuição errada de período) e integracao-shopee.md (estorno 90d) — são duas consequências da mesma causa-raiz, mas com impactos distintos; mantenho 2 entradas referenciando a raiz comum

# Auditoria de Gaps Doc vs. Implementação — divulga-app

**Escopo:** 12 documentos de comportamento × código em `~/Repos/divulga`. 66 gaps brutos → **57 após dedup**.

---

## TL;DR

**Contagem (pós-dedup): 9 críticos · 18 altos · 21 médios · 9 baixos.**

O caminho-feliz de quase todo módulo está implementado e coerente. O que quebra é a **camada de resiliência/orquestração dinâmica e a contabilidade** — exatamente onde o sistema precisa ser confiável para não banir chips, não duplicar mensagem e não mentir número. Três temas concentram os críticos:

1. **A janela de horário da campanha não existe na prática** (envia 03:00 numa janela 09–18h).
2. **A orquestração dinâmica de chips está oca** — piso de cadência (anti-ban), failover, overflow e recalc todos quebrados ou removidos.
3. **A contabilidade de comissão se autodestrói a cada tick** (estimada zera) e a ingestão **dropa link para sempre** num crash.

### Os 5 que eu corrigiria primeiro (maior dano real × esforço baixo-médio)

| # | Gap | Por quê primeiro | Esforço |
|---|-----|------------------|---------|
| 1 | **Comissão estimada zera a cada tick** (passada `validado` cancela `ao_vivo`) | Dashboard de dinheiro mente continuamente; mina toda a confiança no produto | **M** |
| 2 | **Gating de janela é código morto** (pedido sai fora da janela) | Quebra a promessa central da fila; risco de ban e de envio em horário proibido | **P/M** |
| 3 | **Lease perdido não fecha o socket** (split-brain real no failover) | Dois sockets no mesmo número → 440 em loop → ban do chip | **P** |
| 4 | **Ingestão dropa o link para sempre** num crash entre reservar e entregar | Perda silenciosa de venda; viola at-least-once explícito | **M** |
| 5 | **Piso de cadência removido** (só jitter) + **failover de chip não acontece** | Anti-ban por rate ausente + grupo para de ser servido quando chip cai | **M/G** |

> Observação honesta: dois críticos (#1 e o piso de cadência) são **decisões de produto disfarçadas de bug** — o código contradiz o doc *de propósito* (comentários registram a escolha). Decida primeiro se o doc muda ou o código volta. O resto são bugs de verdade.

---

## CRÍTICOS (9)

| Gap | Doc exige vs. hoje | Arquivo:linha | Fix |
|-----|--------------------|---------------|-----|
| **Comissão estimada zera a cada tick** | Reagregação idempotente por conversionId, sem número que "anda". Hoje: a passada `validado` marca `cancelada` toda linha `ao_vivo` recém-gravada (conjuntos disjuntos se canibalizam) | `apps/workers/src/index.ts:740-760`; `packages/domain/src/metricas/reconciliacao.ts:227-249` | **M** |
| **Gating de janela é código morto** | Fila segura o pedido até a janela abrir. Hoje: `pedidoRow` grava `disponivelEm=agora` incondicional; `depositar` vê pedido já existente → retorna `duplicado` → `proximaAbertura` nunca roda; `tickGating` só checa intervalo, nunca HH:MM/dias | `packages/domain/src/producers/pipeline.ts:441-460`; `packages/queue/src/fila.ts:118-143,539-573,623-670` | **P/M** |
| **Lease perdido não fecha o socket (split-brain)** | Perdeu lease → `stop()` imediato fecha socket; janela "lease morto, socket vivo" ≈0. Hoje: `aoPerderRaia` só faz `delete`/`filter`, nunca `destroy()`; janela é infinita → 2º socket no mesmo número → 440 em loop | `apps/workers/src/index.ts:566-569`; `packages/domain/src/chips/runner.ts:107-111`; `packages/transport/src/baileys.ts:509,731` | **P** |
| **Ingestão dropa link para sempre num crash** | Reserva-tentativa + commit; crash entre reservar/entregar é re-disparável (at-least-once). Hoje: chave reservada via `ON CONFLICT DO NOTHING` *antes* do handoff; `entregue_campanha` é escrito mas nunca lido; sem reaper de recuperação. Inclui o caso "msg chega antes da campanha existir" | `packages/domain/src/producers/ingestao.ts:85-104,138-152` | **M** |
| **Piso de cadência removido (anti-ban gutted)** | Todo envio espaçado pelo piso ≈ limite÷janela. Hoje: `registrarEnvio` agenda só `now+jitter`; `pisoMs()` existe mas só roda em teste. *Decisão registrada no comentário* | `packages/domain/src/chips/cadencia.ts:74-88`; `packages/domain/src/chips/runner.ts:122-126` | **M** |
| **Failover não acontece (fallback nunca puxa a raia)** | Chip cai → outro chip do grupo assume. Hoje: `raiasDoChip` filtra só `chipPreferidoId`; `chipFallbackId` é computado/persistido mas **nunca lido** | `packages/domain/src/chips/atribuidor.ts:98-109,191-193` | **M** |
| **Recalc de atribuição só dispara no discovery** | Recalcular em queda/ban/membership/volume com debounce. Hoje: único call de `recalcular` está dentro de `reconciliarMembership` (onGroups); supervisor sobe/desce runner sem recalcular; sem emissor de invalidação | `apps/workers/src/index.ts:516,1393-1428`; `packages/domain/src/chips/sessao.ts:139-208` | **G** |
| **raias() de chip vivo só encolhe** | Overflow: próximo chip assume excedente. Hoje: `raias` setado só em `reconciliarMembership`, depois apenas filtrado para remover; nenhum loop re-lê `raiasDoChip` após recalc → grupo reatribuído nunca passa a ser servido | `apps/workers/src/index.ts:517,568` | **M** |
| **Chip lotado SQUATA o lease (sem overflow)** | Saldo zerado → larga o grupo, próximo assume. Hoje: `saldo<=0` só dorme e retorna; heartbeat segue renovando a raia → ninguém mais adquire | `packages/domain/src/chips/runner.ts:128-133`; `heartbeat.ts:47-58` | **M** |

---

## ALTOS (18)

| Gap | Doc exige vs. hoje | Arquivo:linha | Fix |
|-----|--------------------|---------------|-----|
| **Falha-transitória nunca esgota teto** | Retenta com backoff até teto; esgotado vira ❌ "resolução indisponível". Hoje: cache-HIT `falha_transitoria` curto-circuita sem re-resolver; `tentativas`/`proximaTentativaEm` são write-only; sem MAX → fica ⌛ para sempre | `packages/domain/src/producers/pipeline.ts:80-106`; `link-status.ts:91` | **M** |
| **despacho_incerto fecha fora do onTerminal** | Reaper pós-envio deve fechar cooldown + link-status. Hoje: reaper faz UPDATE cru sem `emitTerminais` → cooldown fica "tentativa" eterna e `link_status` nunca fecha ✅/⚠️ | `packages/domain/src/chips/reaper.ts:134-147`; `apps/workers/src/index.ts:1296-1351` | **M** |
| **Pedido revertido em-voo preso em revogacao_pendente** | Revoke dispara quando o ack chega. Hoje: pedido send-sem-ack é fechado pelo reaper sem chamar `revogarAoConfirmar` (só existe no caminho vivo) → revoke nunca tentado, msg entregue nunca apagada | `packages/domain/src/chips/reaper.ts:131-148`; `runner.ts:194`; `reverter.ts:174-183` | **M** |
| **Controles (forçar+reverter) sem NENHUM teste** | Operação mais destrutiva do sistema (apaga msg / fura dedup). Hoje: zero `*.test.ts` em controles e nos ramos de reverter/despacho_incerto | ausente | **M** |
| **Grupo sem cobertura no disparo rápido nunca detectado/avisado** | Pedido fica em espera + usuário avisado "não-entregável-ainda". Hoje: `varrerCobertura` filtra `origem='campanha'`; disparo nasce `elegivel` e ninguém marca `aguardando_cobertura` nem emite `grupo_descoberto` | `packages/domain/src/chips/cobertura.ts:70`; `reaper.ts:163` | **M** |
| **Web não mostra status por-grupo (porGrupo)** | Status ✅/❌ por grupo + aviso de cobertura na web. Hoje: API retorna `porGrupo[]` mas a UI só renderiza `N/M` agregado | `apps/web/src/features/disparo/index.tsx:69-82`; `apps/api/src/routers/disparo.ts:169-173` | **M** |
| **Reverter por disparo_id não ligado na UI** | Reverter desfaz disparo errado. Hoje: endpoint pronto e correto, mas sem botão/ação na web | `apps/api/src/routers/disparo.ts:190-196`; `apps/web/src/features/disparo/index.tsx` | **P** |
| **Mensagem sem link não reage ❌ nem loga** | Sem link → reage ❌ + registra no log. Hoje: retorna `ignorado_sem_link` em silêncio; header do arquivo até contradiz o doc | `packages/domain/src/producers/ingestao.ts:79-82` | **M** |
| **Circuit breaker + fallback da chave central não existe** | Central banida → degrada por conta, não cai inteira. Hoje: só token-bucket de RPS; nenhuma máquina open/half-open nem trip por taxa de erro/ban | ausente (`token-bucket.ts`, `notificacoes/tipos.ts:131`) | **G** |
| **Estorno detecta só ~7d, não 90d** | conversionId que sumiu da janela re-puxada → cancelado; janelas ≤90d. Hoje: puxada `ao_vivo` é janela móvel de 7d e o sweep filtra `janelaEm` em [now-7d,now] → órfão antigo vira receita fantasma | `apps/workers/src/index.ts:728`; `reconciliacao.ts:214,230-244` | **M** |
| **janelaEm = hora-da-puxada, não tempo da conversão** | Número rotulado pela janela que o produziu. Hoje: `janelaEm=rel.ate` (=now) → relatório de "mês passado" perde comissões re-puxadas hoje; schema nem tem timestamp da conversão | `reconciliacao.ts:200,214`; `consultas.ts:129,196,281,369` | **G** |
| **Reconciliação + consultas de métrica sem NENHUM teste** | Idempotência, substituição, cancelamento, parse utmContent. Hoje: zero testes; foi por isso que o bug das 2 passadas passou | ausente | **M** |
| **Recibo agregado injeta leitor fantasma `user_lid=""`** | Recibo por-participante (LID); transporte não calcula alcance. Hoje: `messages.update` agregado fabrica recibo com `user_jid=""` → +1 "leitor distinto" por mensagem, inflando o piso de alcance | `packages/transport/src/baileys.ts:868-895`; `recibos.ts:42-46`; `consultas.ts:138-159` | **P** |
| **saveAuth do key store pode ressuscitar cred descartada** | Após terminal, nenhum saveAuth em voo regrava a cred. Hoje: guard `terminouTerminal` só no listener `creds.update`, não em `persistirBlob`; key store Signal grava async sem serializar com o descarte | `packages/transport/src/baileys.ts:345-392,542,660-668` | **M** |
| **Membership "apodrece" sem debounce/revalidação** | NotParticipant não invalida na 1ª falha (revalida via groupMetadata ou N falhas). Hoje: nack terminal imediato; e nada marca `participa=false` nem recalcula | `packages/domain/src/chips/runner.ts:211-222` | **M** |
| **Atribuidor ignora "sessão operável"** | Elegibilidade exige sessão operável. Hoje: `sessaoOperavel` default `()=>true` e não é injetado → chip caído/qr_pendente segue elegível como preferido | `packages/domain/src/chips/atribuidor.ts:48-51`; `apps/workers/src/index.ts:386` | **P** |
| **Reset diário não re-puxa raias largadas por overflow** | No reset os chips re-puxam raias largadas. Hoje: reset só recria saldo/cadência; `raias()` só encolhe e nada o repopula | `apps/workers/src/index.ts:1170-1215,568` | **M** |
| **Cotas & justiça não implementada** | Teto de pedidos/dia por conta + fair-share entre tenants. Hoje: `tetoConta`/`cotaDiaria` só aparecem no health display; saldo é por-chip; nenhum round-robin entre contas | `apps/api/src/routers/chips.ts:274`; `despacho.ts:60-65`; `runner.ts` | **G** |
| **Re-rota por "grupo cheio apesar do snapshot" é impossível** | Convite falha por cheio → re-roteia. Hoje: redirector só devolve URL; não há etapa de join que retorne "cheio"; grupo só sai do pool quando o scheduler relê (~5min) | `packages/domain/src/roteador/roteador.ts:94-123` | **G** |
| **Link recém-criado roteia "sem_grupo" por ~5min** | Link sempre manda pro grupo certo. Hoje: `espacoEstimado @default(0)`; `criar`/`definirGrupos` não semeiam; só `reconciliarEspaco` (scheduler, 5min) preenche | `schema.prisma:1189`; `crud.ts:39-42,126-128`; `roteador.ts:153` | **M** |
| **Reserva otimista sob RLS não validada (// WIRE-PROD)** | Decremento atômico com row-lock sob concorrência. Hoje: `SELECT FOR UPDATE` sob `app.conta_id` não confirmado sob a policy RLS; sem teste de concorrência | `apps/redirector/src/adapters.ts:97-99`; `roteador.ts:148-160` | **M** |
| **messageId determinístico não validado e2e** *(dedup: arquitetura + orquestracao-chips)* | Retentativa do mesmo pedido reusa messageId → WhatsApp deduplica. Hoje: formato SHA-256→hex 32-char é SUPOSIÇÃO aberta; se o servidor não deduplicar, crash entre send/ack duplica no grupo | `packages/domain/src/chips/message-id.ts:7-12`; `baileys.ts:923-924` | **P** (validação) |

---

## MÉDIOS (21)

| Gap | Doc exige vs. hoje | Arquivo:linha | Fix |
|-----|--------------------|---------------|-----|
| **Cache de resolução re-resolve a cada link** | Cache por (conta×produto) p/ não re-resolver. Hoje: HIT "resolvido" sem early-return → bate na central toda vez; cache é por-link, não por-produto | `packages/domain/src/producers/pipeline.ts:83-89` | **P** |
| **Pedido FORÇADO contamina campanha_link_status** | Forçar é envio EXTRA, não afeta o ciclo. Hoje: terminal forçado incrementa `grupos_terminais` contra `esperados` que não o incluiu → fecha cedo/ultrapassa | `apps/workers/src/index.ts:1331-1337`; `campanha-terminal.ts:90-99` | **M** |
| **revoke em grupo sem `participant`** | Reverter apaga-para-todos no grupo. Hoje: key sem `participant` (mesmo shape da react que falha em grupo); nunca exercitado e2e | `packages/transport/src/baileys.ts:988-993` | **P** |
| **statusPorGrupo rotula todo pendente como aguardando_cobertura** | Distinguir "escoando N/M" de "sem cobertura". Hoje: API infere cobertura de `estado=pendente` → falso alarme num disparo grande sadio | `apps/api/src/routers/disparo.ts:62-70` | **P** |
| **Estado `falhou` sem rótulo na web** | Agregado "❌ nenhum recebeu". Hoje: UI cai no fallback e mostra texto cru "falhou" com bolinha neutra | `apps/web/src/features/disparo/index.tsx:48-55` | **P** |
| **Progresso N/M não é ao vivo (SSE não consumido)** | "enviando N/M" progressivo. Hoje: web usa `get` sem refetchInterval e não assina o stream; só avança em foco/refetch | `apps/web/src/features/disparo/index.tsx:71-73` | **M** |
| **React final descarta a key persistida do vencedor** | Aplica react pelo `key` do vencedor. Hoje: `aplicarReacaoFinal` nem dá SELECT na coluna `key`; ambos call-sites jogam a key fora antes do transporte | `apps/workers/src/index.ts:1587-1613,463-469` | **M** |
| **Falha do react não logada** | Se react falha, registra no log e segue. Hoje: catch vazio, sem console nem DB → falha 100% invisível | `packages/transport/src/baileys.ts:982-984`; `index.ts:463-469,1609-1613` | **P** |
| **subId não namespaced** | Alfanumérico namespaced (ex. `wf`+hex), nunca sequencial. Hoje: UUID só com hífens removidos, sem prefixo; se id interno for sequencial, vaza ordem/contagem | `packages/domain/src/producers/pipeline.ts:43-46` | **P** |
| **buscarThumbnail não re-encoda JPEG** | Re-encode JPEG (sharp) descasca payload. Hoje: retorna buffer cru; comentário "re-encodado" é falso. (Caminho de produção do card usa sharp; o mecanismo público não) | `anti-ssrf.ts:303-310`; `real-client.ts:170-172` | **P** |
| **Pin de IP anti-SSRF não efetivo (// VALIDAR-E2E)** | Pin do IP + revalidar por hop (anti-rebinding). Hoje: `void ipPinado`; fetch nativo re-resolve DNS → janela de rebinding aberta | `rede.ts:147-148` | **M** |
| **Balde "fora da plataforma" desliza por janela** | "X de Y veio de campanhas". Hoje: total é o validado inteiro mas atribuído é por janela [now-7d,now] deslizante → "X de Y" instável entre ticks | `apps/workers/src/index.ts:763`; `reconciliacao.ts:283-291` | **M** |
| **recibo.cobertura nunca vira "baixa"** | Sinal de saúde do piso. Hoje: INSERT hardcoded `'normal'`; `cobertura_baixa` sempre 0 → indicador morto e enganoso | `packages/domain/src/producers/recibos.ts:43`; `consultas.ts:449` | **P** |
| **parseUtmContent não validado (// VALIDAR-E2E)** | Comissão por grupo via subId2. Hoje: `split('-')` posicional não confirmado; separador errado → tudo cai em "não atribuído" silenciosamente | `reconciliacao.ts:45,87-96` | **P** (validação) |
| **Cupom ad-hoc inline não implementado e2e** | Anexar cupom da biblioteca OU ad-hoc. Hoje: coluna `cupomSnapshot` existe mas é código morto; UI só oferece select da biblioteca | `schema.prisma:493`; `snapshot.ts:61` | **M** |
| **NotParticipant depende de string de erro não confirmada** | send a grupo de que saiu → nack terminal. Hoje: regex sobre `e.message` não validada; string diferente cai em SendFailed → retenta 3× (latência, não corrupção) | `packages/transport/src/baileys.ts:937-939` | **P** (validação) |
| **Health-check usa query `shopeeOfferV2` não confirmada** | Sonda barata que distingue 10035. Hoje: query com VALIDAR-E2E; se schema BR diferir, chave ativa é rebaixada p/ inválida por engano → pausa campanha | `health.ts:37-79` | **P** (validação) |
| **Nada marca grupo membership='cheio'** | Pular grupo cheio por membership. Hoje: só escreve 'ativo'/'inelegivel'; capacidade fica 100% por `espaco_estimado`; filtro de 'cheio' é morto | `roteador.ts:155`; `apps/workers/src/index.ts:501-502,1056` | **P** |
| **Sem teste no roteador/redirector** | Reserva otimista concorrente, seed de espaço, re-rota. Hoje: zero `*.test.ts` → garantias-chave nunca exercitadas | ausente | **M** |
| **quota_proxima nunca emitida** *(dedup: arquitetura + shopee)* | Avisar quota se aproximando. Hoje: tipo declarado, `disponivelGlobal()` exposto, mas zero emissores → métrica morta. Decorre do gap de cotas/circuit-breaker | `notificacoes/tipos.ts:132`; `token-bucket.ts:71` | **M** |
| **Métricas leem tabela `pedido` direto** | Só ler contrato público; nunca tocar tabela interna de fila. Hoje: `tx.pedido.findMany/count` filtra `estado='entregue'` → acopla métricas ao schema da fila | `consultas.ts:77-85,134-355` | **M** |

---

## BAIXOS (9)

| Gap | Doc exige vs. hoje | Arquivo:linha | Fix |
|-----|--------------------|---------------|-----|
| **Idade do head-of-line hardcoded null** | Console mostra idade do head-of-line (sinal de stall). Hoje: retorna `null` (WIRE-RUNTIME) | `apps/api/src/routers/chips.ts:270` | **P** |
| **"Loja não suportada" e "repetido" não viram linha própria** | Relatório por linha: válido/inválido/repetido/loja-não-suportada. Hoje: colapsa em "invalido"/"valido" | `apps/api/src/routers/campanhas.ts:262-291` | **P** |
| **disparo_id regenerado dentro do mutationFn** | Idempotency-key estável por ação. Hoje: `randomUUID()` dentro do mutationFn (risco latente; react-query não retenta mutation por default) | `apps/web/src/features/disparo/index.tsx:110-115` | **P** |
| **$link_cupom é só alias do link do produto** | Tag distinta de $link_produto. Hoje: rende string idêntica (defensável — Shopee não tem endpoint de cupom) | `packages/domain/src/montagem/montar.ts:113` | **P** |
| **Modo mídia sem imagem degrada p/ texto puro** | Mídia = foto+legenda. Hoje: sem `imagemSegura` produz `{tipo:midia}` sem `midia` → transporte cai p/ texto, sem sinalizar | `montar.ts:129-136`; `baileys.ts:946` | **P** |
| **Envio de mídia/hero por URL não validado (// VALIDAR-E2E)** | Hero 1200×630 no WhatsApp. Hoje: pipeline cabeado; falta confirmar que Baileys baixa `md.ref` e que thumb 192px aciona o hero | `baileys.ts:949-951` | **P** (validação) |
| **Entregas datadas por `depositadoEm`, não pela hora do terminal** | Entregas datadas por quando entregaram. Hoje: filtra por `depositadoEm` (enfileiramento); sem campo `entregueEm` | `consultas.ts:135-355`; `pipeline.ts:458` | **M** |
| **Notificação "captação sem grupo elegível" não implementada** | Clique sem grupo é registrado/avisado. Hoje: clique é gravado (mínimo cumprido), mas tipo `captacao_sem_grupo` não existe no catálogo | `roteador.ts:96-104` | **P** |
| **Port `lerContagemMembros` é dead code** | Contagem relida sob demanda. Hoje: implementado mas nenhum chamador do roteador; só refresh periódico do scheduler | `tipos.ts:71-72`; `index.ts:964` | **P** |

---

## Leitura de roadmap

- **Bloco "contabilidade mente" (críticos+altos de metricas/shopee):** comissão zera, janelaEm errado, estorno 7d, recibo fantasma, balde deslizante — tudo a jusante de **2 causas-raiz**: (a) duas passadas que se canibalizam e (b) `janelaEm=now`. Corrigir as 2 raízes + adicionar a suíte de teste ausente resolve ~6 gaps. **Maior alavanca do roadmap.**
- **Bloco "orquestração oca" (5 críticos de chips):** piso, failover, recalc, raias-só-encolhem, lotado-squata. São interdependentes — failover/overflow não funcionam *porque* `raias()` nunca cresce e recalc só roda no discovery. Tratar como **um épico**, não 5 tickets soltos. Esforço **G** agregado.
- **Validações e2e pendentes (7 itens // VALIDAR-E2E):** messageId, parseUtmContent, NotParticipant, health query, pin de IP, mídia/hero, revoke em grupo. Baratos individualmente mas **bloqueiam confiança** em anti-ban e atribuição. Vale uma sessão dedicada de validação contra Baileys/Shopee reais.
- **Cobertura de teste zero** em 3 áreas de alto risco (controles, métricas/reconciliação, roteador/redirector) — onde os piores bugs se esconderam. Os bugs críticos #1 e o de cotas passaram justamente por falta de teste.

**Arquivos que concentram os críticos:** `packages/queue/src/fila.ts`, `packages/domain/src/producers/pipeline.ts`, `packages/domain/src/chips/{runner,atribuidor,reaper,cadencia}.ts`, `packages/domain/src/metricas/reconciliacao.ts`, `packages/domain/src/producers/ingestao.ts`, `apps/workers/src/index.ts`, `packages/transport/src/baileys.ts`.

---

# Gaps por doc (resumos)

- **arquitetura.md** (5): A espinha do contrato (envelope, idempotência por id_pedido, lease exclusivo por raia, despacho atômico, reaper pré/pós-envio ramificando por send_chamado, message-id determinístico, tombstone/cancel, RLS multi-tenant fail-closed) está bem implementada e fiada nos workers. Mas dois pilares do doc estão quebrados na prática: o gating de JANELA da campanha ("libera no horário") é código morto no caminho real, e a Garantia "Cotas & justiça" (teto por conta + fair-share) não existe.
- **campanha.md** (4): O caminho feliz (resolver→dedup→reserva→fan-out→pedido+outbox→relay→terminal→link-status/reação) está coerente com o doc; falham 2 comportamentos de borda que QUEBRAM no uso real (transitória nunca esgota o teto; despacho_incerto do reaper não fecha cooldown nem link-status por não passar pelo onTerminal) + 1 contrato de cache desrespeitado.
- **controles.md** (4): Forçar e Reverter estão implementados e bem fiados end-to-end (forcar.ts/reverter.ts no domínio, acionar.ts + routers na borda, runtime vivo via runtimeControlesDaConta no all-in-one); o buraco real é o pedido despacho_incerto revertido em-voo que fica preso em revogacao_pendente p/ sempre (o ack nunca chega), mais a ausência total de testes na área de maior risco destrutivo.
- **disparo-rapido.md** (7): O caminho-feliz do disparo rápido (fan-out, passagem-livre, rate_key disjunta, id_pedido determinístico, outbox→relay→fila idempotente, agregação terminal concluido/parcial/falhou) está implementado e coerente com o doc; os gaps reais estão no STATUS/AVISO na web e no CONTROLE: o aviso de grupo-sem-cobertura nunca chega ao usuário (varredor de cobertura é campanha-only e a web não renderiza status por-grupo), Reverter por disparo_id não está ligado na UI, e o estado `falhou` não tem rótulo na web.
- **fila-de-envios.md** (2): A maquinaria de fila (SKIP LOCKED, lease de pedido/raia, failover por despacho, cancel CAS, tombstone, idempotencia, intervalo_seg por rate_key, disparo_rapido passagem-livre) esta correta e fiel ao doc; MAS a garantia central "a fila segura o pedido ate a JANELA abrir" esta QUEBRADA no caminho real de campanha — a janela/dias_semana nunca e enforced no deposito de producao nem no tickGating.
- **ingestao.md** (5): O caminho feliz funciona (extrai 1ª URL, dedup cross-chip por messageId com 1 vencedor, ⌛ + semeadura + fechamento monotônico CAS), mas a garantia central do doc — "reserva-tentativa + commit / at-least-once / nunca dropada" — está QUEBRADA: a chave é reservada antes do handoff e um crash (ou campanha ainda não configurada) dropa o link para sempre; além disso o caminho "sem link" não reage ❌ nem loga, ao contrário do que o doc exige.
- **integracao-shopee.md** (8): Núcleo do mecanismo Shopee (assinatura SHA256-concat, separação física central/conta, payloads inline, anti-SSRF em camadas, token-bucket 2-níveis, caches get-or-create/append-only, reconciliação idempotente) está implementado e bem coberto por testes; faltam o circuit-breaker + alerta de quota-próxima da chave central (NÃO implementados, só o tipo de notificação existe), o subId NÃO é namespaced como o doc exige, e a detecção de estorno só cobre 7d (não os 90d do doc) por causa do janelaEm carimbado em now.
- **integracao-zap.md** (4): O transporte cobre bem QR/auth cifrado/versão pinada/baldes de close/ingestão filtrada/echo-guard durável/idempotência por messageId. Os furos NOVOS são os que quebram em uso real: (1) lease perdido NÃO fecha o socket (split-brain real — a garantia nº1 do doc não vale no failover); (2) recibo agregado de messages.update injeta um "leitor" fantasma user_lid="" que infla o piso de alcance; (3) o saveAuth do key store Signal NÃO respeita o terminal — pode ressuscitar a cred descartada.
- **metricas.md** (7): Os 6 relatórios (visão-geral, por-campanha, por-grupo, funil, leitores, captação) existem com rótulos de fonte (firme/defasada/piso), janela explícita, e contabilização de órfãos — isso confere com o doc. MAS a reconciliação de comissão (o coração do "estimada→confirmada idempotente sem dupla contagem") está QUEBRADA no scheduler de duas passadas: a passada `validado` cancela toda comissão `ao_vivo` recém-gravada → comissão_estimada zera a cada tick. Também: `janelaEm` é sempre gravado como "now" (hora da puxada), então toda agregação por janela do relatório atribui comissão ao tempo errado. E `cobertura=baixa` nunca é setado (sinal morto). Reconciliação e consultas não têm NENHUM teste.
- **montagem-do-post.md** (4): O núcleo da montagem (parse/render hermético, blocos {{}}/{{^}}, sorteio determinístico por id_pedido, engine de cupom com todas as guardas, prévia card/mídia, composição paisagem 1200×630 no worker via sharp, validação de template no editor + preview ao vivo) está implementado e bate com o doc, com 57 testes passando e a fiação ponta-a-ponta (snapshot→pipeline→outbox→worker→transport) presente. Gaps novos são de borda: cupom ad-hoc inline do doc §17 não tem write/read path; $link_cupom é só um alias do link do produto; modo mídia sem imagem degrada silenciosamente; e o envio real de mídia/hero por URL no Baileys tem // VALIDAR-E2E aberto.
- **orquestracao-chips.md** (9): O caminho feliz (despacho atômico+idempotente, messageId determinístico, lease_raia exclusivo, reaper ramificando por send_chamado, rampa/reset/saldo) está implementado e coerente com o doc. O que QUEBRA no uso real é toda a camada de orquestração dinâmica: o PISO DE CADÊNCIA (anti-ban central) foi removido do agendamento (só jitter); FAILOVER e OVERFLOW não funcionam (fallback nunca é lido, raias só encolhem, recalc só dispara no discovery); chip lotado SQUATA o lease em vez de largar o grupo; e a invalidação de membership ("apodrece") não existe.
- **roteador-de-convite.md** (7): O esqueleto do roteador existe e bate com o doc no caminho feliz (links N:N, reserva otimista atômica via SELECT FOR UPDATE SKIP LOCKED + decremento, cache-only no redirector, scheduler C14a populando invite/membros e reconciliando espaço, registro de clique com sem_grupo + página de espera). Mas três garantias centrais do doc estão estruturalmente quebradas ou não cobertas: (1) a re-rota por "grupo cheio apesar do snapshot" é impossível porque não há etapa de envio/join que falhe — o redirector só devolve a URL; (2) nada nunca marca grupo como membership='cheio', então o filtro do SELECT por capacidade depende SÓ de espaco_estimado>0; (3) link recém-criado roteia para "sem_grupo" por até ~5min (espaco_estimado default=0, semeado só pelo scheduler), violando a promessa de link que já manda pro grupo certo. Zero testes no módulo roteador/redirector.