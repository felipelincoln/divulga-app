# Arquitetura Técnica e Stack — divulga

Derivada das seções `## Direção` e dos contratos dos 12 docs. O sistema é um SaaS PT-BR single-workspace (sem auth/onboarding/billing), 100% rodável local com WhatsApp e Shopee mockáveis, faltando só o e2e real (chips+credencial) no fim.

A regra-mãe da arquitetura governa a stack: **domínio (campanha, disparo rápido, chips) usa substratos (fila, transporte); o substrato não conhece ninguém acima**. A topologia de processos e os limites de módulo abaixo respeitam essa dependência num sentido só.

---

## 1. Monorepo e linguagem

- **Monorepo pnpm workspaces + TypeScript** em todo lado (back e front são TS — reduz atrito de tipos compartilhados de contrato).
- Estrutura:
  - `apps/api` — web/API (REST/tRPC, ver §5), os endpoints de CRUD/controles/disparo rápido, SSE de notificações.
  - `apps/workers` — processos long-running: os **runners de chip/transporte** (Baileys), os **consumidores da fila**, o **scheduler/reaper**, os workers de resolução Shopee, anti-SSRF e relay de outbox.
  - `apps/redirector` — serviço HTTP minúsculo de 302 (clique de produto) + roteador de convite (302 pro WhatsApp). Separado por blast-radius e perfil de escala (alto RPS, stateless).
  - `apps/web` — front Vite (template satnaing/shadcn-admin).
  - `packages/contracts` — **o envelope do Pedido, hooks do transporte, tipos de feedback terminal, schemas Zod**. Fonte única dos contratos de `arquitetura.md`. Tanto o producer quanto a fila e os chips importam daqui.
  - `packages/db` — Prisma schema + migrations + repositórios.
  - `packages/domain` — campanha, disparo rápido, chips, montagem-do-post, cooldown/dedup (lógica pura, testável sem I/O).
  - `packages/shopee`, `packages/transport` (gateway Baileys), `packages/queue` (wrapper BullMQ), `packages/crypto` (KMS/envelope).

Decisão de impl: TS no back (não Go/Rust) porque o transporte **é** Baileys (Node), e os docs já assumem o ecossistema Node (BufferJSON, makeCacheableSignalKeyStore, BullMQ).

---

## 2. Backend runtime e dados

- **Node.js + TypeScript.** API com **Fastify** (leve, bom com tRPC e SSE).
- **PostgreSQL** (via Prisma) como banco durável de TUDO que não é fila: contas (workspace implícito via `conta_id` em toda tabela), chips, grupos-entidade, campanhas, cupons, templates, variáveis/CTA, reservas de cooldown, registro de despacho (`id_pedido ↔ messageId ↔ batch_id`), mapa subId→grupo, auth-state cifrado dos chips, notificações, métricas materializadas.
- **Redis** — só o que os docs pedem dele: **BullMQ** (fila de envios) + rate-limit (token-bucket Shopee) + leases + TtlSets que precisam sobreviver a multi-processo. NÃO é fonte de verdade de domínio.
- **Outbox + relay at-least-once**: a campanha e o disparo rápido gravam reserva+pedido+linha-de-outbox **na mesma transação Postgres**; um relay worker drena a outbox pra BullMQ. `id_pedido` determinístico cobre o replay (upsert na fila). É o mecanismo crash-safe que `campanha.md` e `disparo-rapido.md` exigem.

Decisão de impl: Postgres é a fonte de verdade durável; Redis/BullMQ é substrato volátil-recriável a partir da outbox. Se o Redis sumir, replay da outbox reconstrói a fila sem duplicar (idempotência por `id_pedido`).

---

## 3. A FILA (substrato durável) — BullMQ/Redis

Os docs travam BullMQ (Redis). Mapeamento dos requisitos da fila pra BullMQ:

- **Raia = grupo.** Uma raia por `grupo_id`. **Consumo exclusivo por raia** → BullMQ **Groups (rate-limited groups da Pro) ou job-key por grupo + lock de raia em Redis**. Como exclusividade por raia é dura, a implementação concreta: um **lease de raia** (`SET grupo_lock NX PX <ttl>`) que o consumidor renova; só o detentor puxa jobs daquele grupo. É o **mesmo lease** que dá single-owner ao socket do transporte (§4) — um lease por (chip↔grupo) coerente.
- **`id_pedido` = jobId** → depósito idempotente (upsert): BullMQ ignora job com id repetido. Cobre replay do relay.
- **Gating de janela** → `delay` calculado pela política (segura até a janela abrir). Fora da janela, recomputa delay.
- **Intervalo por `rate_key`** → rate-limit por chave (BullMQ rate-limiter por group/rate_key). `rate_key`=grupo na campanha; `rate_key` disjunta com intervalo 0 no disparo rápido (jobs distintos, sem rate-limit → nascem disponíveis).
- **Lease/visibility-timeout + ack/nack** → BullMQ lock + `moveToCompleted`(ack=entregue)/`moveToFailed` terminal (nack=não_entregue). Lease expirado sem ack → `stalled` reapresenta (sem affinity, como o doc pede).
- **Tombstone durável** → tabela Postgres `pedido_tombstone(id_pedido)`: antes de re-depositar no replay, checa tombstone; cancelado/terminal não ressuscita. (BullMQ sozinho não dá tombstone que sobreviva a remoção do job — por isso vive no Postgres.)
- **Feedback terminal roteado por `origem`** → ao fechar o job, um listener publica o terminal pro producer (campanha fecha cooldown; disparo agrega por `disparo_id`). A fila não ramifica por origem no caminho de envio (jobs opacos); só o feedback.
- **Cancelamento** (`cancel(id_pedido)`/lote por `batch_id`): remove jobs `pendentes` (compare-and-set — job em lease ativo falha naturalmente) + grava tombstone.
- **Multi-tenant/cotas**: prefixo de fila por `conta_id` + teto pedidos/dia por conta no rate-limiter, pra um tenant não afogar chips dos outros (`arquitetura.md` Cotas & justiça).

Decisão de impl: o "exatamente uma vez no wire" NÃO é da fila — é do consumidor via `messageId` determinístico. A fila garante só exclusividade+durabilidade. Evitar motor de workflow pesado (doc explícito).

---

## 4. O TRANSPORTE (gateway Baileys) — 1 socket por número

- **Baileys, 1 número = 1 socket = 1 `WaConnection`**, versão WA-Web **pinada** (constante conhecida-boa, override por env, buscada ≤1× na subida do processo com timeout+cache+fallback logado — nunca fetch ao vivo por socket dentro de `connect()`).
- **Single-owner por lease**: a vida do socket é amarrada a um lease vivo (o **mesmo** lease da fila/chips). Loop curto verifica posse; perdeu lease → `stop()` imediato (janela lease-expirado/socket-vivo ≈0, senão split-brain 440). `reapStale` recupera lease morto.
- **Auth-state cifrado em repouso**: blob `{creds, keys}` (BufferJSON, makeCacheableSignalKeyStore) **AES-256-GCM com `key_id`** rotacionável. Transporte só conhece `loadAuth`/`saveAuth`; cripto+persistência fora dele (em `packages/crypto` + Postgres). Sem file-store em produção.
- **Config anti-ban fixa e imutável entre reconexões**: `markOnlineOnConnect:false`, `syncFullHistory:false`, `generateHighQualityLinkPreview:false`, browser estável, logger silent.
- **Hooks crus** expostos (transporte não sabe quem consome): `onQr`/`onOpen`/`onLoggedOut`/`onGroups`/`onInbound`/`onReceipts`/`send`/`react`/`revoke`.
- **`send(jid, content, messageId)`** recebe messageId de fora (determinístico do `id_pedido`); só envia com socket `open`, senão erro síncrono `NotConnected` (sem ack, sem consumir). `messageId` no TtlSet `sent` ANTES de `sendMessage` (echo-guard).
- **Ingestão na borda do transporte**: filtro notify/append, só grupo `@g.us`, anti-replay 90s contra relógio do host, echo-guard via `sent`, dedup nível-1 `seen` por-conexão (~10min). Dedup durável cross-chip fica a jusante (na camada de ingestão, §6).
- **Resiliência/ban**: classifica `statusCode` em baldes (terminal 401/403/device_removed → não reconecta, descarta cred, pede QR novo; 440 reconecta 1×; 515 reconecta já; transitório backoff teto 60s; reset só após STABLE_MS≈30s; teto de reconexões estaciona o chip).
- **Gap de Direção registrado**: proxy `socks5h` por sessão (IP residencial BR, agent+fetchAgent mesmo IP) NÃO implementado — egress por IP do host é "esperado-a-banir", restringir a piloto pequeno. Revalidação de membership pré-send via `groupMetadata` NÃO implementada (só casa contra snapshot). Registro de `sent` durável por messageId (gateando inbound fromMe pós-restart) é requisito antes de produção.

---

## 5. Front ↔ back — recomendação: tRPC + SSE

- **tRPC** entre `apps/web` (TanStack Query) e `apps/api`. Razão: monorepo TS, contratos compartilhados via `packages/contracts`, type-safety end-to-end sem OpenAPI/codegen, casa nativamente com TanStack Query (o template satnaing/shadcn-admin já usa Query). CRUD completo + habilitar/desabilitar de todas as entidades vira procedures tRPC tipadas.
- **SSE (Server-Sent Events)** para tempo-real do back→front: QR cru pra pintar (`onQr`), estado de sessão do chip, **notificações in-app** (grupo descoberto, chip caiu, chaves Shopee falharam, despacho_incerto, reverter parcial), status do disparo rápido (enviando N/M), profundidade de fila/observabilidade do console do operador. SSE > WebSocket aqui: fluxo é majoritariamente server→client, reconecta sozinho, atravessa proxy fácil. Mutations vão por tRPC; o push vem por SSE.
- O **redirector** (`apps/redirector`) é HTTP puro (não tRPC): rota `GET /r/:wrapper` → 302, emite evento `{batch_id, grupo_id, ts}`; rota de convite `GET /i/:link` → escolhe melhor grupo (reserva otimista) → 302 pro `groupInviteCode`.

Decisão de impl: tRPC (não REST puro nem GraphQL). REST seria aceitável mas perde o type-share grátis do monorepo; o redirector fica fora do tRPC por ser borda pública de alto RPS.

---

## 6. Módulos de domínio e apoio (limites de processo)

- **Campanha** (em `apps/api` para ingestão de links + em `apps/workers` para resolução/fan-out): resolução Shopee (3 desfechos, retry de transitória com backoff+teto), dedup por produto canônico, reserva de cooldown atômica (`INSERT ON CONFLICT DO NOTHING` por conta×produto×grupo×ciclo), fan-out → montagem → pedido com `id_pedido` determinístico (hash conta×origem=campanha×produto×grupo×ciclo), depósito via outbox.
- **Disparo rápido** (em `apps/api`): valida submit, recebe `disparo_id` (idempotency-key do cliente), fan-out por grupo, `id_pedido=hash(conta×rota=rapido×disparo_id×grupo)`, política passagem-livre, `rate_key` disjunta intervalo 0, outbox. Status agregado por `batch_id` na web.
- **Chips/orquestração** (em `apps/workers`, long-running): consome a fila sob lease+ack, atribuição guloso least-loaded incremental (~50 linhas, preferido+fallback estilo cooperative-sticky do Kafka), saldo diário atômico idempotente por `id_pedido`, despacho durável (`despachado(id_pedido)→{número,messageId}` + débito atômico, depois `send_chamado`, depois `send`), reaper de número morto (pré-send→reabre failover/estorna; pós-send→despacho_incerto fecha entregue), warmup/piso de cadência (≈limite_efetivo÷janela_ativa)+jitter.
- **Ingestão** (em `apps/workers`): dedup durável cross-chip por (grupo_entrada×messageId) reserva-tentativa+commit, extrai 1ª URL, entrega `{link,grupo,messageId,key}` à campanha, aplica reação ⌛→✅/⚠️/❌ (um writer = vencedor da dedup, monotônica).
- **Montagem do post** (`packages/domain`, puro): render hermética ordem-fixa (estrutura→valores literais), blocos condicionais `{{}}`/`{{^}}`, sorteio de `$variável` determinístico por pedido, cupom (validação shopId/mínimo/validade/desconto-efetivo), preço com desconto, envelope `{tipo:card|mídia,...}`, paisagem 1200×630.
- **Integração Shopee** (`apps/workers` + `packages/shopee`): cliente GraphQL **auto-assinado `SHA256(AppId+Timestamp+Payload+Secret)` hex** (NÃO HMAC), header `Authorization: SHA256 Credential=...`. Chave central só-leitura (`productOfferV2`, instância física sem `generateShortLink`) + chaves-da-conta opcionais (`generateShortLink`, `conversionReport`/`validatedReport`). Token-bucket global + teto/conta + cache de produto compartilhado. subId1=campanha/subId2=grupo alfanumérico sem hífen. KMS/envelope encryption pros secrets (decifrado só no worker de assinatura, em memória, reassinado por chamada). Worker anti-SSRF isolado (allowlist host, rejeita IP privado, pin de IP por hop, teto redirects, re-encode JPEG sharp).
- **Métricas** (`apps/api` leitura, materialização em `apps/workers`): lê só contratos públicos (clique do redirector, comissão Shopee, `onReceipts`, terminal do producer). Cada número rotulado por confiabilidade. Reconciliação idempotente por `conversionId`.
- **Controles** (`apps/api`): Forçar (campanha, `forçado_seq` da idempotency-key) + Reverter (lote por `batch_id`: cancel pendentes via producer→fila + `revoke` por messageId; "revogar-ao-confirmar" pro em-voo). Idempotente por `batch_id`.
- **Roteador de convite** (`apps/redirector`): links ilimitados, melhor grupo (menos cheio, reserva otimista por clique), `groupInviteCode`+`groupMetadata` cacheados via chip admin.
- **Notificações** (transversal, Postgres + SSE): sistema in-app coerente alimentado pelos "avisa o usuário" (grupo descoberto, chip caiu/banido/estacionado, chaves Shopee perderam acesso em operação, despacho_incerto, reverter parcial, quota Shopee próxima, resolução indisponível). Entidade `notificacao` com ciclo de vida (não-lida/lida/arquivada), push via SSE.

---

## 7. Grupos como entidade persistente (decisão de impl travada)

O grupo deixa de ser só um JID: entidade `grupo` por conta com ciclo de vida **{descoberto, ativo, saiu, cheio, curado}**, reconciliada com o discovery (`onGroups` no `open`) e com os erros de send ("não sou participante" → após confirmação por N falhas/`groupMetadata`, marca saída). Lastreia atribuição de chips, fan-out de campanha, curadoria por chip, cooldown, métricas por grupo, e destinos do roteador de convite.

---

## 8. Topologia de processos

- `api` (1+ instâncias, stateless atrás de LB): tRPC + SSE + ingestão de links + controles. Pode escalar horizontal.
- `transport-workers` (long-running, **stateful por lease**): cada processo roda N runners de chip (1 socket/número). Escala por nº de chips; lease garante single-owner mesmo com vários processos.
- `queue-consumers`: puxam a fila por raia (frequentemente co-localizados com transport-workers, pois o chip que consome é o que despacha — mesmo lease).
- `scheduler/reaper`: gating de janela, reset diário de saldo no fuso da conta, reaper de número morto, recálculo de atribuição com debounce, health-check periódico de chaves Shopee, pull de comissão.
- `shopee-workers`: resolução, conversão de link, anti-SSRF (egress restrito, isolado).
- `relay`: drena outbox→BullMQ.
- `redirector`: stateless, alto RPS, separado.

---

## 9. Estratégia de DEV/TESTE com WhatsApp e Shopee MOCKÁVEIS

Crítico pro objetivo "100% local, e2e real só no fim". Os contratos limpos dos docs (transporte expõe hooks crus; Shopee expõe mecanismos) tornam os dois substratos externos **injetáveis por interface**.

- **Transporte mockável**: `packages/transport` exporta uma interface `Transport` (os 9 hooks). Implementações: `BaileysTransport` (real) e `FakeTransport` (mock). O fake:
  - gera QR fake e dispara `onOpen` no "scan" simulado (botão na UI dev ou chamada de teste);
  - `onGroups` devolve grupos sintéticos configuráveis;
  - `send` registra a mensagem em memória/Postgres-de-teste e devolve ack (ou `NotConnected`/erro de membership sob demanda, pra exercitar reaper/failover);
  - injeta `onInbound` (link colado) e `onReceipts` programaticamente — um **painel/endpoint dev** "simular link no grupo de entrada" e "simular recibo";
  - simula quedas/ban (baldes de statusCode) pra testar failover, despacho_incerto, estacionamento.
- **Shopee mockável**: `packages/shopee` exporta interface `ShopeeClient`. `FakeShopeeClient` resolve produtos de um catálogo fixture (incluindo casos: resolvido, inválido-definitivo, item-fora-do-programa→degrada, falha-transitória→retry, 10030→backoff), gera shortlinks fake, devolve relatórios de comissão sintéticos, e thumbnails locais (sem rede → anti-SSRF inerte no fake).
- **Seleção por env**: `TRANSPORT=fake|baileys`, `SHOPEE=fake|real`. Default local = fake/fake. O e2e real final só troca as flags + injeta credencial real.
- **Redis/Postgres locais** via docker-compose. BullMQ roda real em dev (é leve) — só os dois substratos externos são mockados.
- **Testes**: unit puro em `packages/domain` (cooldown, dedup, render hermética, atribuição); integração com fila+fakes (failover, idempotência de replay, exatamente-uma-vez, gating de janela); contract tests garantindo que campanha e disparo produzem envelopes válidos do `packages/contracts`. Teste de capacidade física: "chave central nunca chama `generateShortLink`" (a instância não expõe o método).

---

## 10. Front (template satnaing/shadcn-admin)

Vite + React 19 + Tailwind v4 + shadcn + TanStack Router + TanStack Query, default theme do template (sem decisão de cor agora). Telas construídas do zero a partir dos docs: conectar chips (QR via SSE) + curadoria de grupos por chip; CRUD+habilitar/desabilitar de campanhas, cupons, templates (com editor + prévia ao-vivo "como fica no WhatsApp" + validação de bloco balanceado), variáveis/CTA, chips, grupos; disparo rápido (msg crua + multi-select de grupos + status N/M); controles (Forçar/Reverter); dashboard de métricas (clique firme / comissão defasada / leitura piso); central de notificações; console do operador (profundidade de fila, head-of-line, warmup, cota, saúde da resolução).

## Decisões de impl tomadas
- Monorepo pnpm + TypeScript em todo lado (back e front); contratos compartilhados em packages/contracts como fonte única do envelope do Pedido e dos hooks do transporte.
- Node.js + Fastify no backend (Baileys é Node, docs já assumem o ecossistema Node).
- PostgreSQL (Prisma) como fonte de verdade durável de tudo que não é fila; Redis/BullMQ como substrato volátil recriável a partir da outbox.
- Front<->back via tRPC (type-safety end-to-end no monorepo, casa com TanStack Query do template) + SSE para push server->client (QR, estado de chip, notificações, status de disparo, observabilidade). Mutations por tRPC, push por SSE.
- Redirector e roteador de convite como serviço HTTP separado (apps/redirector), fora do tRPC, por blast-radius e alto RPS stateless.
- Tombstone de pedido vive no Postgres (não no BullMQ), pois precisa sobreviver à remoção do job e ao replay do relay.
- Lease unico e coerente: o mesmo lease dá consumo exclusivo de raia (fila), single-owner do socket (transporte) e 1-chip-por-grupo (chips). Implementado como lock Redis por (chip<->grupo) com renovação curta.
- Outbox+relay at-least-once em transação Postgres (reserva+pedido+outbox juntos); id_pedido determinístico cobre replay via upsert na fila.
- Grupo como entidade persistente com ciclo de vida {descoberto,ativo,saiu,cheio,curado}, reconciliada com onGroups e erros de send.
- Sistema de notificações in-app como entidade Postgres com ciclo de vida (não-lida/lida/arquivada) + push SSE, alimentado por todos os 'avisa o usuário' dos docs.
- Substratos externos (WhatsApp, Shopee) atrás de interfaces injetáveis (Transport, ShopeeClient) com implementações Fake/Real selecionadas por env (TRANSPORT/SHOPEE=fake|real); default local = fake/fake; painel/endpoint dev pra simular onInbound/onReceipts/quedas. Redis+Postgres reais via docker-compose.
- Atribuição de chips como guloso least-loaded incremental (~50 linhas, preferido+fallback estilo cooperative-sticky do Kafka), sem solver nem hashing como planner.
- Versão WA-Web pinada por constante (override env), buscada <=1x na subida com fallback logado; sem caret no manifesto do Baileys.
## Dependências
- packages/contracts (envelope do Pedido, hooks do transporte, feedback terminal) é dependência de TODAS as frentes — precisa ser definido primeiro e travado.
- Frente da FILA (BullMQ/Redis) depende do desenho de lease compartilhado; e o transporte e os chips dependem desse mesmo lease — frentes fila/transporte/chips são acopladas pela primitiva de lease.
- Frente CHIPS depende do contrato da fila (lease+ack/nack) e dos hooks do transporte (send/onGroups/sessão).
- Frente CAMPANHA depende de Integração Shopee (resolução 3 desfechos + conversão de link) e de Montagem do post.
- Frente Integração Shopee depende da camada de cripto/KMS (envelope encryption dos secrets) e do worker anti-SSRF.
- Frente DISPARO RÁPIDO e CAMPANHA dependem do mesmo contrato producer->fila (outbox/relay/idempotência por id_pedido).
- Frente NOTIFICAÇÕES depende dos sinais emitidos por chips (descoberto/caiu/incerto), Shopee (chaves falharam/quota), controles (reverter parcial) — é consumidora transversal.
- Frente MÉTRICAS depende dos contratos públicos de redirector, Shopee, transporte (onReceipts) e do feedback terminal do producer — é a última a estabilizar.
- Frente FRONT (satnaing/shadcn-admin) depende das procedures tRPC e do canal SSE estarem definidos.
- Provisionamento de domínio próprio (subdomínio por conta) para redirector/convite é externo ao módulo — dependência de infra fora do código.
## Riscos
- IP de datacenter é o gatilho de ban nº1 observado ('roda local, bane em produção'); proxy socks5h residencial BR por sessão NÃO está implementado e o inventário de IP residencial BR é raso — risco direto ao e2e real final. Mitigar: tratar egress do host como esperado-a-banir, restringir a piloto pequeno, cotar IP/4G BR antes de prometer escala.
- Janela 'lease expirado, socket ainda vivo' precisa ser ~0; um event-loop travado num transport-worker pode causar split-brain (dois sockets no mesmo número → 440 em loop). Exige loop de verificação de lease curto e robusto, fora do hot-path bloqueável.
- Tombstone + idempotência por id_pedido precisam ser perfeitos: qualquer brecha no replay do relay/outbox ou no upsert da fila vira post duplicado no grupo (dano visível ao usuário e a chips).
- Fragilidade versão-sensível do Baileys: recibo/ack de grupo já foi observado funcionar enquanto o conteúdo do upsert de grupo não chega ao handler; pin de versão estável é obrigatório e upgrades são mudança revisada, não npm install.
- Chave central Shopee é ponto único de falha de TODA a plataforma (quota/ban global); zona cinza jurídica (Shopee não endossa por escrito app central só-leitura multi-tenant). Exige token-bucket global + circuit breaker + degradação por conta; risco jurídico aceito conscientemente.
- Formato do utmContent com 2 subIds (campanha+grupo) é caminho crítico da reconciliação por grupo e ainda é gap aberto (separador/parse posicional não confirmado contra relatório real) — pode quebrar a atribuição de comissão por grupo.
- Limites reais de envio do WhatsApp e rate-limit da Shopee (10030) não são publicados; números de warmup/cadência e cota são heurísticos — risco de calibração só verificável empiricamente, viver no conservador.
- Read-receipt por-membro em grupo não tem confirmação de spec e degrada em grupo grande; métrica de leitura deve ficar rotulada como piso, nunca taxa — risco de over-promise no dashboard.
- Echo/dedup em memória (sent/seen) não sobrevive a restart; sem o registro durável de 'sent' por messageId, um echo do próprio outbound pode re-entrar como inbound e re-divulgar — requisito antes de produção.
- Acoplamento fila<->transporte<->chips pela primitiva de lease é o ponto mais delicado da arquitetura: um erro na semântica do lease compromise as três garantias centrais (exclusividade de raia, single-owner de socket, 1-chip-por-grupo) ao mesmo tempo.