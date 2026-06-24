The scaffold matches the derivation exactly. I have everything I need — the five fronts plus confirmed ground truth on the UI scaffold and the 12 docs. Consolidating now.

---

# PLANO DE BUILD — divulga (consolidado)

**Premissa de escopo travada:** single-workspace, **sem auth / onboarding / billing**. `conta_id` é constante implícita (`CONTA_PADRAO`), carimbada em toda query no servidor, nunca na borda HTTP. CRUD + habilitar/desabilitar pleno em todas as entidades configuráveis. WhatsApp e Shopee mockáveis (e2e real só no fim). Front = `divulga-ui` (template `shadcn-admin` já scaffolded em `/Users/felipe/Repos/divulga-ui`). Docs de comportamento (12) em `/Users/felipe/Repos/divulga`.

---

## 1) VISÃO & ESCOPO

**O que é:** SaaS PT-BR de divulgação automática para afiliados Shopee via WhatsApp. Um operador conecta chips (números), cura grupos, e dispara conteúdo por **duas rotas** que compartilham a MESMA fila e os MESMOS chips:
- **Campanha** — produto obrigatório; resolve link Shopee, monta o post (template+cupom+variáveis+preview), faz fan-out por grupo, com cooldown anti-repetição.
- **Disparo rápido** — mensagem crua (sem montagem); fan-out por grupo, passagem-livre.

**A regra-mãe da arquitetura:** *domínio (campanha, disparo rápido, chips) usa substratos (fila, transporte); o substrato não conhece ninguém acima.* Dependência num sentido só.

**Dentro do escopo:**
- CRUD + enable/disable + excluir (soft) de: chips, grupos, campanhas, cupons, templates, variáveis, links de convite, chaves Shopee da conta.
- **Grupos como entidade persistente** (não só JID) com ciclo de vida reconciliado com o discovery.
- **Notificações in-app** (sistema único que consolida os ~12 "avisa o usuário" espalhados pelos docs).
- Métricas (clique firme / comissão defasada / leitura-piso), controles (Forçar/Reverter), roteador de convite (captação), console do operador.

**Fora do escopo (agora):** login, onboarding, billing, multi-conta na UI (mas `conta_id` atravessa o schema para futuro). Proxy residencial por sessão e revalidação de membership pré-send são gaps de Direção conhecidos (ver §6/decisões pendentes).

**Anti-ban é central:** piso de cadência por chip = `ceil(janela_ativa_horas × 3600 / limite_efetivo_do_dia)` + jitter; warmup/rampa; 1 socket por número; config Baileys fixa entre reconexões.

---

## 2) STACK & ARQUITETURA

**Monorepo pnpm + TypeScript** (back e front TS — contratos compartilhados sem codegen).

**Pacotes/apps:**
- `packages/contracts` — **fonte única**: envelope do Pedido, hooks do transporte, tipos de feedback terminal, schemas Zod. Importado por producer, fila e chips. **Definir e travar primeiro.**
- `packages/db` — Prisma schema + migrations + repositórios (Postgres).
- `packages/domain` — campanha, disparo, chips, montagem-do-post, cooldown/dedup (lógica pura, testável sem I/O).
- `packages/transport` — gateway Baileys atrás de interface `Transport` (9 hooks); impls `BaileysTransport` (real) e `FakeTransport` (mock).
- `packages/shopee` — interface `ShopeeClient`; impls real + `FakeShopeeClient`.
- `packages/queue` — wrapper BullMQ.
- `packages/crypto` — KMS/envelope encryption.
- `apps/api` — Fastify + tRPC + SSE; CRUD/controles/ingestão de links/disparo rápido.
- `apps/workers` — runners de chip/transporte, consumidores da fila, scheduler/reaper, workers Shopee, anti-SSRF, relay de outbox.
- `apps/redirector` — HTTP puro (fora do tRPC): 302 de clique de produto + roteador de convite. Alto RPS, stateless, blast-radius isolado.
- `apps/web` — o `divulga-ui` existente.

**Dados:**
- **PostgreSQL (Prisma)** = fonte de verdade durável de TUDO que não é fila. **RLS por `conta_id` ligado desde já** (mesmo com uma conta) — retrofit depois é arriscado.
- **Redis** = só substrato volátil: BullMQ (fila), token-bucket Shopee, leases, TtlSets multi-processo. Recriável a partir da outbox; nunca fonte de verdade de domínio.

**Front↔back:** **tRPC** (TanStack Query, type-safety end-to-end) para CRUD + mutations; **SSE** para push server→client (QR, estado de chip, saldo ao vivo, notificações, status de disparo N/M, observabilidade). Redirector fica fora do tRPC.

**Topologia de processos:** `api` (stateless, escala horizontal) · `transport-workers` (stateful por lease, N runners/processo) · `queue-consumers` (co-localizados com transport, mesmo lease) · `scheduler/reaper` · `shopee-workers` (egress isolado) · `relay` (outbox→BullMQ) · `redirector`.

**Dev/teste com mocks:** `TRANSPORT=fake|baileys`, `SHOPEE=fake|real`; default local = `fake/fake`. Painel/endpoint dev simula `onInbound` (link colado), `onReceipts`, quedas/ban (baldes de statusCode). Redis+Postgres reais via docker-compose; BullMQ roda real (é leve). Só os dois substratos externos são mockados. E2e real final = trocar flags + injetar credencial.

---

## 3) DATA MODEL (consolidado, sem conflito)

Postgres. PK `id` uuid v7 salvo dito. `conta_id` (FK, NOT NULL) em toda tabela de domínio (eixo RLS). `criado_em`/`atualizado_em` em todas. Enums Postgres. **Toda entidade-config ganha `estado ∈ {ativo, desabilitado, arquivado}` + `desabilitado_em`/`arquivado_em`** (ver §6 ciclo de vida).

**Resolução dos conflitos entre frentes (decisões travadas neste plano):**
- **Pedido**: a *verdade* do pedido + tombstone vivem em **Postgres**; BullMQ é só fila de trabalho (`jobId = id_pedido`). No depósito/replay, **consulta-se o tombstone antes de re-enfileirar**. Resolve o risco "dois lugares de verdade" das frentes Schema vs Arquitetura.
- **Lease**: tabela `lease_raia` em **Postgres** como verdade durável para o reaper decidir pré/pós-envio; a trava operacional rápida pode espelhar em Redis (`SET NX PX`). É o **MESMO lease** para raia (fila) + socket (transporte) + 1-chip-por-grupo.
- **Tombstone**: modelado como registro durável próprio (pode ser a própria linha de pedido pós-terminal).

**Núcleo (lista de tabelas, agrupado):**

| Área | Tabelas |
|---|---|
| Tenant | `conta` (fuso, janela_ativa, cooldown default), `conta_quota` |
| Chip/transporte | `chip` (label, telefone, limite_diario, jitter, rampa, estado_sessao), `chip_auth` (blob AES-256-GCM + key_id/iv/tag), `chip_outbound_durable` (echo-guard durável por messageId) |
| Grupo | `grupo` (jid UNIQUE por conta, subject, estado, membros_count, chip_preferido), `chip_grupo` (curadoria N:N: pode_enviar/is_admin/participa/falhas_membership), `atribuicao_grupo` |
| Campanha | `campanha` (template/cupom/fonte/preview/agendamento/cooldown_override), `campanha_grupo` (N:N), `campanha_link_status` (status ⌛/✅/⚠️/❌ por link) |
| Produto/Shopee | `produto_canonico` (cache cross-conta, UNIQUE shop_id×item_id), `produto_thumbnail`, `resolucao_cache` (por conta×produto), `chave_shopee_conta` (KMS handle, estado), `subid_mapa` (append-only), `link_afiliado_cache` (get-or-create) |
| Montagem | `template` (versionado, validado), `variavel`+`variavel_valor`, `cupom` |
| Fila/pedido | `pedido` (id_pedido determinístico, origem opaca, sub_estado, disponivel_em/depositado_em), `pedido_tombstone`, `outbox` |
| Disparo | `disparo` (disparo_id do cliente = batch_id), `disparo_grupo` (N:N) |
| Cooldown | `reserva_cooldown` (PK conta×produto×grupo×ciclo×forcado_seq, ON CONFLICT DO NOTHING, estado tentativa/definitiva/liberada) |
| Despacho/saldo | `despacho` (id_pedido↔messageId↔batch_id, send_chamado, atômico com saldo), `saldo_diario` (fonte única do limite), `lease_raia` |
| Clique/comissão | `redirect_wrapper`, `clique_evento` (append-only), `comissao` (idempotente por conversionId), `comissao_fora_plataforma`, `recibo_leitura` (LID — risco LGPD) |
| Convite | `convite_link`, `convite_link_grupo`, `grupo_invite_cache`, `convite_clique_evento` |
| Transversal | `notificacao` (tipo enum, severidade, entidade_ref, dedup_key, lido_em/resolvido_em), `acao_forcar`, `lote_reverter`, `ingestao_dedup` (durável cross-chip) |

**Chaves de idempotência (mapa congelado):** `id_pedido` (determinístico, base32(sha256(...))[:26]) · `disparo_id` (cliente) · `campanha_id` · `messageId = "3EB0"+sha256(id_pedido).hex.upper[:28]` *(SUPOSIÇÃO — validar contra Baileys pinado, ver pendências)* · `(grupo_entrada×messageId)` · `(conta×produto×grupo×ciclo×forcado_seq)` · `conversionId` · `(shop_id,item_id)` · `(conta,produto,campanha,grupo)`. **A função de hash do `id_pedido` precisa ser versionada/congelada** — mudá-la entre deploys quebra idempotência.

**Durável vs efêmero:** tudo acima é Postgres exceto: lease/visibility BullMQ, TtlSet `sent`/`seen` em memória, token-bucket da chave central, versão WA-Web pinada, cache `membros_count` (TTL). `lease_raia` é a fronteira (verdade durável no Postgres, espelho operacional no Redis).

---

## 4) API (contratos por área)

REST/tRPC sobre TanStack Query; SSE para realtime. `Idempotency-Key` header nas 3 mutations com efeito externo (disparo/forçar/reverter). Listas: `{items, nextCursor, total?}`. Erro: `{error:{code,message,details?}}`.

- **Campanhas** — `GET/POST/PATCH/DELETE /campanhas` · `:id/pause|resume` · `:id/links` (colagem → relatório por linha, 3 desfechos) · `:id/log` (status por grupo) · `:id/lotes` · `:id/forcar` (Idempotency-Key) · `POST /lotes/:batch_id/reverter`.
- **Disparo rápido** — `POST /disparos` (Idempotency-Key = disparo_id) · `GET /disparos/:id` (enviando N/M) · `:id/reverter` · SSE `/stream/disparos/:id`.
- **Chips** — CRUD + `:id/enable|disable` · `:id/connect|logout` · `GET /chips/health` · SSE `/stream/chips/:id/session` (qr|open|logged_out|estacionado) + `/stream/chips` (saldo ao vivo).
- **Grupos** — `GET/PATCH /grupos` (sem POST manual; criação via discovery) · `:id/marcar-curado|arquivar` · curadoria por chip: `GET/PUT /chips/:id/grupos` · `:id/grupos/rediscover`.
- **Cupons / Templates / Variáveis** — CRUD + enable/disable. `POST /templates/validar` (bloco balanceado) · `/templates/preview` (render "como fica no WhatsApp") · `GET /templates/tags`.
- **Métricas** (read-only) — `/visao-geral`, `/por-campanha`, `/por-grupo`, `/funil`, `/leitores`, `/captacao`. Cada payload com `fonte_confiabilidade ∈ {firme,defasada,piso}` + janela explícita + `nao_atribuido`.
- **Notificações** — `GET /notificacoes` · `/unread-count` · `:id/read` · `/read-all` · SSE `/stream/notificacoes`.
- **Convites** — CRUD + enable/disable (redirect 302 público fica no `apps/redirector`).
- **Config** — `GET/PATCH /config` (fuso, cooldown, janela) · `GET/PUT/DELETE /config/shopee` (secret write-only) · `/config/shopee/health-check`.

**Payloads-chave:** Pedido (interno, não exposto cru) · Post renderizado `{tipo:card|midia,texto,midia?,previa?}` · Status por grupo `entregue|nao_entregue|aguardando_cobertura|em_cooldown|descoberto`.

---

## 5) TELAS + CRUD (mapeado pro divulga-ui)

Confirmado no scaffold: stubs existem para `campanhas/disparo/cupons/metricas/numeros`; faltam rotas para grupos/templates/notificações/convites/settings·shopee. Padrão CRUD canônico = copiar `features/tasks` (Sheet/mutate-drawer) e `features/users` (action-dialog). Enable/disable = `Switch` na coluna + row-action (sem modal).

| Tela | Rota | Tipo |
|---|---|---|
| Início/Dashboard | `/` | cards observabilidade (fila, saúde chips, head-of-line, cliques/comissão) |
| Campanhas | `/campanhas` | data-table + **wizard Sheet 6 passos** (fonte→produto→template+cupom→preview→grupos→agendamento) + detalhe/log + Forçar/Reverter |
| Disparo rápido | `/disparo` | **form de composição** (textarea+multiselect) + histórico (N/M) + Reverter |
| Números/Chips | `/numeros` | data-table + **dialog QR** (qrcode.react, SSE até onOpen) + saldo/aquecimento + curar grupos |
| Grupos **(nova)** | `/grupos` | data-table, estado de vida + curadoria por chip + re-descobrir |
| Cupons | `/cupons` | action-dialog CRUD + validação (% exige teto) |
| Templates **(nova)** | `/templates` | data-table + **editor com prévia ao vivo** (blocos {{}}/{{^}} + formatação WhatsApp) + aba Variáveis |
| Métricas | `/metricas` | dashboards rotulados por confiabilidade + date-range ≤90d |
| Notificações **(nova)** | `/notificacoes` | central + **sino no header** (badge) |
| Convites **(nova)** | `/convites` | data-table CRUD + multiselect grupos + copy URL |
| Settings | `/settings/*` | Conta (fuso/janela/cooldown) + **Chaves Shopee (nova sub-rota, write-only)** + Notificações |

**Limpeza:** remover do template `apps/chats/tasks/users/help-center` e o grupo auth (Clerk) do nav; app abre direto no shell. Empty states com CTA; criar campanha/disparo disabled até ≥1 chip + ≥1 grupo curado.

---

## 6) DECISÕES DE IMPL RESOLVIDAS (lista única definitiva)

**Notificações** — tabela única `notificacao` com 12 tipos catalogados (grupo_descoberto, chip_caiu/banido/estacionado, chip_440_loop, chaves_shopee_falharam, despacho_incerto, chave_central_quota, resolucao_esgotou, captacao_sem_grupo, reverter_nao_acionavel, grupo_perdido_membership, revogacao_pendente). Coalescência via `dedup_key = hash(tipo×entidade×janela)` com ON CONFLICT DO UPDATE +contador (janela **por-tipo**, não global). **Auto-resolução** pelo emissor do estado oposto. Aparece em sino+drawer+badge inline; push SSE. `grupo_descoberto` só notifica quando há PEDIDO esperando sem cobertura (surgimento no discovery é silencioso).

**Grupos-entidade** — entidade `grupo` com `id` interno estável ≠ jid (a raia da fila usa `grupo_id`, não jid). **Dois ciclos ortogonais:** curadoria/operação (ativo/desabilitado/arquivado, do usuário) e membership (descoberto/saiu/cheio, do discovery/erro de send). Reconciliação roda no `onOpen` (snapshot `onGroups`) e no erro de send "não sou participante". Anti-flap: não invalida na 1ª falha; `saiu` só quando cai o último `chip_grupo`. Discovery é snapshot, não evento contínuo (gap conhecido).

**Conectar chip** — botão cria linha `chip` em `aguardando_qr` e sobe runner (loadAuth null = pareamento fresco); `onQr` pinta QR (rotaciona); `onOpen` grava telefone + dispara discovery; `onLoggedOut` **reusa a MESMA linha** (preserva label/curadoria/histórico). Estado de conexão ortogonal ao de aquecimento. Auth AES-256-GCM com key_id, cripto fora do transporte.

**Sem login** — `conta_id` fixo (env `CONTA_PADRAO`); boot direto no shell, rota inicial = Chips; seed cria conta+template default(De/Por)+fuso (dev também semeia transporte mock).

**Formatos faltantes resolvidos** — `id_pedido = base32(sha256(conta∥origem∥...))[:26]`, domínios disjuntos por origem; `forcado_seq = sha256(idempotency_key)[:8]` (não contador). `messageId = "3EB0"+sha256(id_pedido).hex.upper[:28]`. Redirector `/r/:batch_id/:grupo_id/:token` (produto) + `/c/:link_convite/:origem` (captação). Piso `ceil(janela_h×3600/limite_efetivo_dia)` + `proximo_envio_permitido_em` por chip. Outbox+relay at-least-once na mesma tx; reaper ramifica por `send_chamado` (true→despacho_incerto fecha entregue+notifica; false→estorna/failover). Lease único `{recurso,owner,expira_em}` com heartbeat curto.

**Ciclo de vida CRUD transversal** — **DESABILITAR** = soft, reversível, NÃO toca em-voo. **EXCLUIR** = arquivamento + tombstone lógico; **nunca** hard-delete enquanto houver pedido pendente / despacho / relatório ≤90d referenciando; coleta física é job assíncrono. Exclusão **não cancela em-voo automaticamente** (regra "nada se perde calado") — dispara notificação + oferece Reverter explícito. Snapshot resolve "editar/excluir em uso": post+template_version materializados no pedido. Template removido em uso → produção futura **bloqueia** (não inventa default). Cupom/variável removidos → degradam graciosamente (sem cupom / tag vazia). IDs de atribuição histórica são append-only (nunca cascateiam delete).

---

## 7) ROADMAP FASEADO

Ordem dirigida pela regra-mãe (substrato antes de domínio) e pelas dependências entre frentes.

**Fase 0 — Fundação.** `packages/contracts` (envelope Pedido, hooks Transport, feedback terminal, Zod) + `packages/db` (Prisma schema completo do §3, RLS por conta_id, migrations) + `packages/crypto` (envelope encryption) + docker-compose (Postgres+Redis) + seed conta padrão. *Entrega:* schema migrado, contratos travados. *Testa:* migrations sobem; RLS bloqueia cross-conta; round-trip cifra/decifra auth.

**Fase 1 — Fila/transporte (substratos).** `packages/queue` (BullMQ: jobId=id_pedido, delay=janela, rate-limit por rate_key, lease/ack/nack) + `lease_raia` durável + `pedido_tombstone` consultado no depósito. `packages/transport` interface `Transport` + `FakeTransport` + echo-guard durável. *Entrega:* depósito idempotente, exclusividade de raia, fake emite QR/onOpen/onGroups/send. *Testa:* replay não duplica; tombstone não ressuscita; lease single-owner sob 2 consumidores.

**Fase 2 — Chips/despacho.** Consumo sob lease+ack, atribuição guloso least-loaded incremental, `despacho`+`saldo_diario` atômicos, `send_chamado`, reaper (pré/pós-envio), warmup/piso+jitter, máquina de sessão do chip + `chip_auth`. *Entrega:* chip puxa→despacha→envia (fake) com saldo e cadência. *Testa:* failover de não-despachado; despacho_incerto fecha entregue; débito atômico falha em saldo zero; piso respeitado.

**Fase 3 — Shopee/montagem.** `packages/shopee` (assinatura SHA256, chave central só-leitura vs chaves-conta, token-bucket, anti-SSRF, `FakeShopeeClient`) + `produto_canonico`/`resolucao_cache`/`thumbnail` + `packages/domain` montagem (render hermética, blocos, sorteio determinístico, cupom, preview) + bibliotecas template/variavel/cupom. *Entrega:* link→produto resolvido→post montado. *Testa:* 3 desfechos de resolução; cupom morto não entra; "chave central nunca chama generateShortLink" (capacidade física); render determinística por id_pedido.

**Fase 4 — Campanha/disparo (producers).** Campanha (ingestão de links 3-desfechos, dedup por produto canônico, reserva de cooldown atômica, fan-out→montagem→pedido, outbox) + disparo rápido (validação, disparo_id, passagem-livre) + relay outbox→fila + ingestão (dedup durável cross-chip, reação ⌛→✅/⚠️/❌). *Entrega:* link no grupo de entrada → posts nos grupos-alvo. *Testa:* relatório por linha; cooldown bloqueia reenvio no ciclo; reação monotônica; campanha e disparo na mesma fila sem colisão de id.

**Fase 5 — Controles/métricas/roteador.** Forçar (forcado_seq) + Reverter (cancel por batch_id + revoke + revogar-ao-confirmar) + redirector (302 + clique_evento) + métricas (clique/comissão/recibo rotulados) + roteador de convite (melhor grupo, reserva otimista, invite_cache). *Entrega:* override auditado, reversão idempotente, dashboards, captação. *Testa:* Reverter idempotente por batch_id; Forçar bloqueado se há original não-terminal; comissão reconcilia por conversionId.

**Fase 6 — Notificações.** Tabela `notificacao` + emissores nos pontos certos (chips/shopee/controles/campanha) + coalescência + auto-resolução + SSE. *Entrega:* feed in-app vivo. *Testa:* chip piscando não floda; auto-resolve ao reconectar.

**Fase 7 — Front wiring.** Limpar template; registrar rotas novas; tRPC client + SSE; telas do §5 ligadas aos contratos; editor de template com prévia ao vivo (compartilhar renderer com `packages/domain`); qrcode.react. *Entrega:* app navegável end-to-end com fake/fake. *Testa:* CRUD+enable/disable em todas as entidades; QR→conectado; wizard de campanha produz post; status N/M ao vivo.

**Fase 8 — Auditoria/hardening.** Tombstone+idempotência sob fault-injection; LGPD do `recibo_leitura` (TTL/anonimização); retenção/particionamento dos append-only; coleta física pós-arquivamento; RLS auditado; chave de hash congelada/versionada. *Testa:* kill-restart no meio do despacho não duplica nem perde.

**Fase 9 — Validação e2e real.** Trocar `TRANSPORT=baileys`/`SHOPEE=real`, injetar credencial, **piloto pequeno** (egress por IP de host = esperado-a-banir até proxy existir). Validar `messageId` aceito pelo Baileys pinado e parse do utmContent contra relatório real. *Testa:* envio real a 1 grupo; dedup no wire; reconciliação de comissão por grupo.

---

## Pontos que AINDA precisam de decisão do dono

1. **Proxy residencial BR por sessão** — não implementado; é o gatilho de ban nº1. Decidir: cotar IP residencial/4G BR antes de prometer escala, ou aceitar piloto pequeno com egress de host. **Bloqueia escala do e2e real (Fase 9).**
2. **Formato do `messageId` determinístico** — `"3EB0"+sha256(...)` é suposição; validar contra o Baileys pinado antes da Fase 2 finalizar. Se rejeitado, quebra dedup-no-wire e reenvio-preso-ao-número.
3. **`utmContent` com 2 subIds (campanha+grupo)** — separador/parse posicional não confirmado contra relatório real Shopee. Quebra silenciosamente a comissão por grupo se divergir.
4. **Unicidade vs tombstone** — arquivar não libera label de chip / `$slug` / código de cupom; reativar pode colidir com novo de mesmo nome. Decidir: unicidade só entre não-arquivados + sufixo ao reativar, OU bloquear criação igual a arquivado vivo.
5. **LGPD do `recibo_leitura` (LID)** — finalidade/consentimento/retenção não modelados; decidir TTL ou anonimização antes de produção.
6. **Despausa de campanha após falha de chaves Shopee** — caminho de re-ativação (reconectar chaves → reativar campanha) precisa ser explícito para não deixar campanhas presas em "pausada".

Riscos de implementação mais delicados (não exigem decisão, mas exigem cuidado): o lease único compartilhado fila↔transporte↔chips (janela "lease expirado/socket vivo" deve ser ~0, senão split-brain 440) e a atomicidade do par `despacho`/`send_chamado` (erro fecha entrega-fantasma ou reabre duplicata real).