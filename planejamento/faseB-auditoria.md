Vou consolidar a auditoria. Os dados já estão todos no payload fornecido (12 docs + varredura de mock), então vou processá-los diretamente e cruzar duplicatas entre docs para entregar o relatório acionável.

# RELATÓRIO DE PRODUCTION-READINESS — divulga-app

Auditoria consolidada de 12 documentos de comportamento + varredura de mock. Honesto, sem inflar nem minimizar.

---

## 1) PLACAR DE COBERTURA POR DOC

| Doc | Implementado | Parcial | Faltando | Divergente | Mock/Stub | Total |
|---|---:|---:|---:|---:|---:|---:|
| arquitetura.md | 14 | 0 | 1 | 1 | 0 | 16 |
| campanha.md | 16 | 8 | 3 | 0 | 2 | 29 |
| disparo-rapido.md | 11 | 3 | 1 | 0 | 1 | 16 |
| orquestracao-chips.md | 13 | 8 | 1 | 2 | 0 | 24 |
| fila-de-envios.md | 13 | 3 | 2 | 2 | 0 | 20 |
| ingestao.md | 5 | 5 | 2 | 1 | 0 | 13 |
| montagem-do-post.md | 16 | 5 | 0 | 1 | 2 | 24 |
| integracao-shopee.md | 6 | 8 | 1 | 0 | 0 | 15 |
| integracao-zap.md | 18 | 8 | 4 | 2 | 0 | 32 |
| metricas.md | 11 | 4 | 1 | 1 | 0 | 17 |
| controles.md | 12 | 0 | 3 | 0 | 2 | 17 |
| roteador-de-convite.md | 4 | 3 | 5 | 2 | 3 | 17 |
| **TOTAL** | **139** | **55** | **24** | **12** | **12** | **242** |

Leitura honesta: **~57% implementado pleno**. O núcleo de envio (fila, runner, despacho, transporte Baileys, montagem de template, disparo rápido) está sólido e real. A periferia de **ativação, controle e captação** é onde mora a maior parte da dívida — e quase todos os críticos são **wiring**, não lógica de domínio (o domínio costuma estar completo e testado; falta o call-site de runtime).

---

## 2) LACUNAS REAIS PRIORIZADAS (duplicatas já fundidas)

### CRÍTICO

**C1 — Ingestão do grupo de entrada totalmente órfã**
`transport.onInbound` nunca é ligado ao handler `onInbound()` do domínio (apps/workers/src/index.ts só liga `onReceipts`, linha 242). Além disso `carregarCampanhaPorGrupoEntrada` (ingestao.ts:45) não tem implementação concreta. Links colados no grupo de entrada **jamais viram pedidos**.
FIX: assinar `transport.onInbound` no `iniciarChip`, implementar `carregarCampanhaPorGrupoEntrada` (lookup campanha por `grupoEntradaJid`), injetar `aplicarReact`/`aplicarReacao` e usar o echo-guard durável (ver C2).
*(funde: ingestao.md ×2, campanha.md fonte-ingestão, VARREDURA-MOCK)*

**C2 — Echo-guard de produção é in-memory (real-only violado)**
apps/workers/src/index.ts:205 usa `criarEchoGuard(new InMemoryOutboundStore())`; o store durável Postgres (`echo-guard-prisma.ts`, `chip_outbound_durable`) existe mas nunca é fiado. Após restart, o próprio outbound reentra como inbound `fromMe` e re-divulga.
FIX: trocar `InMemoryOutboundStore` por `prismaEchoStore`.
*(funde: ingestao.md, integracao-zap.md §echo-guard)*

**C3 — Gating de janela nunca roda → campanha com política nunca entrega**
`fila.tickGating` existe mas não tem chamador de runtime. Pedidos de campanha com política nascem `aguardando_janela` (pipeline.ts:384) e o pull só lê `elegivel` → **presos para sempre**.
FIX: adicionar loop de `tickGating` no `iniciarOrquestracao`.

**C4 — Espaçamento por `intervalo_seg` é ignorado**
`tickGating` promove 1 por `rate_key` por chamada mas não compara `último liberado + intervalo_seg <= agora`; `intervalo_seg` viaja na política e nunca é lido. Mesmo com o tick rodando, o espaçamento não é enforçado.
FIX: gravar/consultar timestamp de última liberação por `rate_key` e gatear por intervalo. **(decisão do dono: confirmar se intervalo_seg ainda é desejado dado que a cadência por-chip virou jitter — ver §4).**

**C5 — Aquecimento (rampa) não-funcional**
Nenhum job avança `estadoRampa`/`limiteEfetivoHoje`; worker usa `?? 200` estático. Chip em `aquecendo` fica preso no limite inicial para sempre. Anti-ban prometido não existe.
FIX: cron/loop diário que avança a curva ~7d, transiciona `aquecendo→aquecido`, recomputa `limiteEfetivoHoje`, e dispara reconfiguração da cadência (ver A-recompute).

**C6 — Reset diário do saldo não acionado → chip dorme "lotado" para sempre**
`garantirSaldoDia` roda 1× no boot; sem scheduler que crie a linha do novo dia na virada do fuso, `saldoRestante` retorna 0 e o chip vira lotado permanente. Acoplado a "re-puxa no reset".
FIX: loop que detecta virada de dia no fuso da conta e cria a linha de saldo + reconfigura cadência.

**C7 — Conversão de afiliado Shopee morta fim-a-fim**
`context.ts:96`/`acionar.ts:109` chamam `criarShopeeDoEnv()` sem `chavesConta`/`estadoChavesConta` → `deps.shopee.conta` sempre `undefined` → pipeline cai no link genérico mesmo com `converterAfiliado=true`. Some-se a C8: o `appSecret` decifrado nunca é produzido (config.ts:233 é `// WIRE-RUNTIME`). **Sem afiliação não há comissão.**
FIX: decifrar `appSecretRef` e injetar `chavesConta` ao construir o client da conta.

**C8 — Decrypt do segredo Shopee + health-check são stub**
PUT cifra e guarda `appSecretRef`, mas nenhum call-site decifra (config.ts:233). Health-check (config.ts:214-249) só grava `healthCheckEm=now`, não sonda a Shopee, estado nunca vira `ativa` de verdade; não há health-check periódico.
FIX: implementar decrypt em memória no assinador + sonda assinada ao conectar e periódica.

**C9 — Reconciliação de comissão Shopee sem produção de dados**
`reconciliarComissao` (consumo) é real e completo, mas **ninguém puxa** `conversionReport`/`validatedReport` (sem body GraphQL de relatório, sem `scrollId`, sem call-site/cron). Tabela `comissao` nunca populada → funil de conversão sempre zero.
FIX: implementar a puxada paginada (scrollId, janela ≤90d) e agendar a reconciliação.

**C10 — Forçar envio inoperante (endpoint)**
Domínio `forcar()` completo e testado, mas campanhas.ts:367-397 lança `TRPCError NOT_IMPLEMENTED` (resolução link→produto + montagem comentadas). Inacessível fim-a-fim.
FIX: fiar resolução+montagem e chamar `forcar()`.

**C11 — Reverter é stub (campanha e disparo)**
campanhas.ts:411-432 e disparo.ts:196-219 injetam hooks no-op (`fila.cancelar` retorna vazio, `transportePorChip:()=>null`). O domínio roda mas **nada é cancelado nem revogado**; tudo cai em `nao_acionavel`.
FIX: injetar a `Fila` real e um `transportePorChip` que resolve o transporte vivo do chip.
*(funde: controles.md ×2, campanha.md, disparo-rapido.md, VARREDURA-MOCK ×2)*

**C12 — revogarAoConfirmar nunca acionado**
Existe e está correto (reverter.ts:237-287) mas não tem chamador; o runner que recebe o ack (runner.ts:174) não o invoca. Item marcado `revogacao_pendente` nunca é auto-revogado.
FIX: chamar `revogarAoConfirmar` no caminho de ack do runner.

**C13 — UI da campanha de produto inalcançável**
web/campanhas/index.tsx só usa `create`/`list`. Sem UI para colar links (`campanhas.links`), log, update/pause/resume/archive, forçar, reverter. O fluxo principal de **divulgação de PRODUTO** não existe na web; só disparo rápido envia ponta-a-ponta.
FIX: construir as telas e ligar aos procedures (que dependem de C7/C10/C11 para terem efeito).

**C14 — Roteador de convite: fluxo de produção é um adapter degenerado**
A classe `Roteador` (reserva otimista + decremento + re-rota + re-busca de invite) nunca é instanciada fora de testes. O redirector usa `escolherConvite` (adapters.ts:72) que só faz `findMany` read-only. Cascata de falhas:
- **Reserva otimista ausente** → cliques concorrentes convergem no mesmo grupo, estouram o limite.
- **`espacoEstimado` nunca semeado** (default 0) → ordenação degenera, limite de 1024 nunca aplicado.
- **`grupo_invite_cache` nunca populado** → `escolherConvite` sempre retorna null → **todo clique cai na página de espera**.
- **Port `LeitorConviteTransporte` sem impl** (Baileys não expõe `groupInviteCode`/`groupMetadata`).
FIX: implementar `groupInviteCode`/`groupMetadata` no BaileysTransport; popular invite-cache e contagem de membros via chip admin; instanciar o `Roteador` real no redirector (reserva otimista + re-rota).
*(funde: roteador-de-convite.md ×6, integracao-zap.md §leituras de grupo, metricas.md captação)*

### ALTO

**A1 — Falha-transitória de link não tem teto** (campanha.md): `tentativas` incrementa mas `MAX`/`proximaTentativaEm` nunca lidos → transitória reprocessável indefinidamente sem terminal. FIX: comparar contra teto N/T e converter em `resolucao_indisponivel`.

**A2 — Sem retry/reagendamento automático do link transitório** (campanha.md): nenhum scheduler de reenqueue; link fica ⌛ até re-trigger manual. FIX: job de reagendamento (acoplado a A1).

**A3 — Status/log da campanha cego para colagem** (campanha.md §Status): `acionarColagem` nunca chama `abrirLinkStatus`/`semearContagem`; links colados não geram `campanhaLinkStatus`. FIX: abrir link-status na fonte colagem.

**A4 — Status agregado do disparo nunca fecha** (disparo-rapido.md): `Disparo.statusAgregado` criado como `enviando` e nunca escrito; sem agregação ✅/⚠️/❌ como no irmão campanha. GET/LIST presos em `enviando`. FIX: agregar terminais e fechar o estado do lote.

**A5 — Notificação `grupo_descoberto` não emitida** (campanha.md/disparo-rapido.md/ingestao.md): só comentários; aviso ao usuário não dispara (push proativo ausente). FIX: emitir a notif na transição `aguardando_cobertura`.

**A6 — Reação final no zap nunca aplicada** (ingestao.md/campanha.md): `iniciarFeedbackCampanha` chamado sem `aplicarReacao` → `if(fechou && aplicarReacao)` sempre falso. FIX: passar adaptador linkStatusId→key→`transport.react`.

**A7 — Recompute de cadência quando o limite muda** (orquestracao-chips.md): `Cadencia.configurar` só roda no boot; não reage a rampa/reset. FIX: reconfigurar no evento de mudança de limite (acoplado a C5/C6).

**A8 — Membership apodrece terminaliza na 1ª falha** (orquestracao-chips.md, divergência de spec): runner.ts:200 dá nack terminal `nao_participante` imediato; doc exige N falhas ou revalidação via `groupMetadata`. FIX: contador de falhas / revalidação antes de perder o grupo.

**A9 — Feedback terminal não-durável** (fila-de-envios.md): `emitTerminais` é fan-out in-memory best-effort; crash entre commit e entrega perde o feedback (cooldown não fecha, status não agrega). Doc exige outbox de feedback. FIX: implementar outbox de feedback durável.

**A10 — Gating de janela ignora fuso e nunca reflete a abertura real** (fila-de-envios.md): pipeline grava `disponivelEm=agora` sempre; `proximaAbertura` (UTC) é dead-code no fluxo de campanha. FIX: producer normaliza fuso e semeia `disponivel_em` da próxima abertura.

**A11 — Token-bucket Shopee efêmero single-process** (integracao-shopee.md): quota global não compartilhada entre instâncias. FIX: Redis (decisão de deploy multi-instância).

**A12 — Sem circuit breaker na chave central** (integracao-shopee.md): só token-bucket por chamada; `quota_proxima` nunca emitida; sem estado banido/half-open. FIX: breaker com fallback por conta + alerta.

**A13 — Re-encode JPEG / anti-SSRF é stub** (integracao-shopee.md, montagem): `anti-ssrf.ts:303` devolve bytes crus; `sharp` não é dependência. Sem strip de metadados / defesa decompression-bomb. FIX: adicionar `sharp` e re-encodar de fato.

**A14 — Pin de IP não aplicado** (integracao-shopee.md): `void ipPinado`; fetch nativo não força o connect-IP → janela de DNS-rebinding. FIX: `undici.Agent` com IP pinado.

**A15 — Card/preview nunca enviado; composição 1200×630 é marcador de string** (montagem-do-post.md ×3): `baileys.ts:856` só manda `{text}` para card; `montar.ts:74` concatena `#paisagem-...` sem compositor. Controles de título/descrição/imagem e hero card são no-op. FIX: compositor de imagem real + envio do preview/mídia composta. **(decisão do dono: card grande pode ser anti-ban indesejado — confirmar.)**

**A16 — leaseGuard não revalidado com socket vivo** (integracao-zap.md): revalidação só na borda de reconexão; perda de lease com socket saudável não detectada (split-brain). FIX: loop curto de revalidação dentro do runner.

**A17 — Baileys não expõe leituras de grupo** (integracao-zap.md): sem `groupInviteCode`/`groupMetadata` → roteador depende de port sem impl. (Mesma raiz de C14.)

**A18 — Proxy por sessão ausente** (integracao-zap.md): egress por IP de datacenter, "esperado-a-banir". Doc marca como Direção. **(decisão do dono / infra.)**

**A19 — Parse posicional do utmContent não validado E2E** (metricas.md): `split('-')` posicional com `// VALIDAR-E2E`; se o separador real divergir, toda comissão cai no balde "fora". FIX: validar contra relatório real.

**A20 — Lacunas de teste** (vários docs): sem testes em `packages/queue` (SKIP LOCKED, CAS, idempotência, rate_key), `metricas` (reconciliação substitui-vs-soma), `controles` (forcar/reverter/revogarAoConfirmar), `roteador` (reserva otimista). FIX: cobrir invariantes críticos.

### MÉDIO

- **M1** Cache por (conta×produto) re-resolve no HIT feliz (campanha.md) — re-chama rede em todo replay; cacheia por link cru, não por produto.
- **M2** Relatório de colagem sem status `repetido`/`loja_nao_suportada` (campanha.md) — colapsam em `invalido`.
- **M3** Reserva: `não-entregue` sempre vira `liberada`; falta ramo "número caiu antes de enviar → mantém `tentativa`" (campanha.md) — risco de re-disparar produto.
- **M4** `despacho_incerto` não confirma reserva como definitiva no handler de campanha (campanha.md).
- **M5** Lotes/`revertivel` heurístico derivado de `pedido.groupBy` (campanha.md, `// WIRE-RUNTIME`).
- **M6** Ponte SSE→prod depende de Redis pub/sub inexistente; N/M ao vivo só em dev single-process (disparo-rapido.md).
- **M7** Evento de invalidação de atribuição sem debounce; só discovery dispara recálculo (orquestracao-chips.md).
- **M8** Aquecimento não usado como teto de carga na atribuição (orquestracao-chips.md).
- **M9** `messageId` determinístico: formato aceito pelo Baileys não validado E2E (arquitetura/orquestracao/zap).
- **M10** Recibo órfão não vira balde "não atribuído" (metricas.md); `cobertura_baixa` é métrica morta (sempre 0).
- **M11** Canal redundante `messages.update` injeta recibos sintéticos sem `userJid` e timestamps fabricados (integracao-zap.md, divergente) — risco de poluir métricas.
- **M12** Receipts `receiptTimestamp/readTimestamp` `// VALIDAR-E2E` (integracao-zap.md).
- **M13** Jitter de produção hardcoded `{1000,5000}` em vez de derivar da cadência/config da conta (integracao-zap.md).
- **M14** Endereço de convite é host global, não subdomínio por conta (roteador-de-convite.md, `// WIRE-RUNTIME`).
- **M15** Página de espera é global por env, não default da conta (roteador-de-convite.md).
- **M16** `captacao_sem_grupo` não existe no catálogo de notificações (roteador/metricas).
- **M17** Higiene de deps: zod 4.x e 3.x coexistindo no workspace (arquitetura.md).

### BAIXO

Override de cooldown por produto ausente; `ESTADOS_NAO_TERMINAIS=['pendente']` apenas; preview do editor não renderiza formatação WhatsApp visualmente; `$link_cupom` é alias do link do produto; produto sem par canônico recusa montar (não cai no genérico); `ua/ip` hash calculado e descartado (sem coluna); ranking de leitores não cruzado com clique; `reapStalePedidos`/`reapStaleLeases` simples são dead-code; tabela `ingestao_dedup` cresce sem poda; router de convite refaz CRUD inline (duplicação); ingestão sem link ignora silenciosamente (deveria reagir ❌).

---

## 3) RESQUÍCIOS DE MOCK/STUB/WIRE — LISTA DEFINITIVA PARA ZERAR O REAL-ONLY

Itens onde código de produção é **inerte, no-op ou fake**:

1. `apps/workers/src/index.ts:205` — `new InMemoryOutboundStore()` → trocar por `prismaEchoStore` (echo-guard durável). **[C2]**
2. `apps/api/src/routers/campanhas.ts:367-397` — `forcar` lança `NOT_IMPLEMENTED`. **[C10]**
3. `apps/api/src/routers/campanhas.ts:411-432` — `reverter` com `fila.cancelar` no-op + `transportePorChip:()=>null`. **[C11]**
4. `apps/api/src/routers/disparo.ts:196-219` — `reverter` com os mesmos stubs no-op. **[C11]**
5. `apps/api/src/context.ts:96` / `acionar.ts:109` — `criarShopeeDoEnv()` sem `chavesConta` → conversão de afiliado morta. **[C7]**
6. `apps/api/src/routers/config.ts:233` — decrypt do `appSecretRef` é `// WIRE-RUNTIME` (não implementado). **[C8]**
7. `apps/api/src/routers/config.ts:214-249` — health-check de chaves é stub (só grava timestamp). **[C8]**
8. `packages/shopee/src/anti-ssrf.ts:303-310` — `jpeg: resp.body` (bytes crus); `sharp` ausente. **[A13]**
9. `packages/shopee/src/rede.ts:148` — `void ipPinado` (pin de IP TODO). **[A14]**
10. `packages/domain/src/montagem/montar.ts:74-77` — composição 1200×630 é marcador de string `#paisagem-...`. **[A15]**
11. `apps/redirector/src/adapters.ts:72-95` — `escolherConvite` minimalista (read-only, sem reserva/decremento/re-rota); classe `Roteador` real nunca instanciada. **[C14]**
12. `LeitorConviteTransporte` (roteador/tipos.ts:65) — port sem impl de produção; só fake em teste. **[C14/A17]**
13. `apps/api/src/routers/campanhas.ts:332-359` — `lotes` derivado de `pedido.groupBy` (`// WIRE-RUNTIME`). **[M5]**
14. `apps/api/src/routers/convites.ts:69` — `urlPublica` com host global (`// WIRE-RUNTIME`). **[M14]**
15. Não-stubs mas **dead-code de runtime** (lógica real sem call-site): `fila.tickGating` [C3], `revogarAoConfirmar` [C12], `reconciliarComissao` [C9], `Roteador`/`reconciliarEspaco`/`obterInviteCode` [C14], rampa de aquecimento [C5], reset diário [C6], `reapStalePedidos`/`reapStaleLeases`.

Observação: os `// VALIDAR-E2E` no transporte Baileys e no cliente Shopee real **não** são stubs — são notas honestas sobre código real pendente de validação contra credencial/wire vivo. Não contam como mock, mas bloqueiam o "pronto para prod".

---

## 4) DIVERGÊNCIAS INTENCIONAIS A CONFIRMAR (decisão do dono)

1. **Cadência: intervalo vs piso** — `cadencia.ts:84` agenda próximo = `now + jitter(min,max)` e **não soma mais o piso** janela/limite (200/dia ≈ 7min/msg seria lento p/ broadcast). Volume ainda travado pelo gate de saldo. **Confirmado pelo auditor como intencional.** → Decorrência: `intervalo_seg` da política (C4) fica órfão — **confirmar se ainda deve existir**.
2. **Membership na 1ª falha** (A8) — código terminaliza imediato; spec quer N falhas/revalidação. Divergência funcional, não decisão de design declarada → **provável bug, confirmar**.
3. **Canal `messages.update`** (M11) — recibos sintéticos sem participante, não previsto no doc → **confirmar se manter (e mascarar das métricas) ou remover**.
4. **Escrita dentro do módulo de métricas** — `reconciliacao.ts` escreve em `comissao`, contrariando "§Garantias: não escreve" — divergência de fronteira (ingestão dentro do read-layer). **Confirmar se aceitar ou extrair camada de ingestão.**
5. **`$link_cupom` = link do produto** — alias, não link distinto (Shopee não tem endpoint de cupom). Coerente com a Direção do doc.
6. **Proxy/egress por IP de datacenter** (A18) e **leitura groupMetadata pré-send** — marcados como Direção/não-implementados; alinhados à spec mas críticos para anti-ban em prod.

---

## 5) VEREDITO — CHECKLIST PARA "100% IMPLEMENTADO, ZERO MOCK"

O esqueleto de envio (fila, runner, despacho, Baileys, montagem de template, disparo rápido) está **real e pronto**. O que separa o estado atual de "production-ready" é majoritariamente **fiação de runtime de domínio já-pronto** + algumas peças genuinamente faltantes (rampa, reset, puxada de comissão, compositor de imagem).

**Bloqueadores absolutos (sem isto, funções inteiras não existem em prod):**

- [ ] **C1** Fiar `onInbound` + implementar `carregarCampanhaPorGrupoEntrada` (ingestão do grupo de entrada)
- [ ] **C2** Echo-guard durável (`prismaEchoStore`) no worker
- [ ] **C3** Loop de `tickGating` no runtime
- [ ] **C4** Enforçar `intervalo_seg` por `rate_key` (ou decidir removê-lo — §4.1)
- [ ] **C5** Job de rampa de aquecimento (avança estado + limite + reconfigura cadência)
- [ ] **C6** Job de reset diário de saldo no fuso da conta
- [ ] **C7 + C8** Decrypt do `appSecret` + injeção de `chavesConta` + health-check real (conversão de afiliado viva)
- [ ] **C9** Puxada paginada de comissão (scrollId) + agendamento da reconciliação
- [ ] **C10** Fiar endpoint `forcar`
- [ ] **C11** Injetar `Fila` + `transportePorChip` reais nos dois `reverter`
- [ ] **C12** Chamar `revogarAoConfirmar` no ack do runner
- [ ] **C13** UI da campanha de produto (colar/log/editar/pausar/forçar/reverter)
- [ ] **C14** Roteador de convite real: `groupInviteCode`/`groupMetadata` no Baileys + popular invite-cache/contagem + instanciar `Roteador` (reserva otimista + re-rota)

**Necessários para operar com segurança/correção (alto):**

- [ ] A1+A2 (teto + reagendamento de link transitório), A3 (link-status na colagem), A4 (agregar status do disparo), A5 (notif grupo_descoberto), A6 (react final), A7 (recompute de cadência), A8 (membership tolerante), A9 (outbox de feedback durável), A10 (gating com fuso), A13 (re-encode sharp), A14 (pin de IP), A16 (revalidação de lease), A19 (validar utmContent E2E), A20 (testes de queue/metricas/controles/roteador)
- [ ] A11/A12/A18 — **decisões de deploy/infra do dono** (Redis para quota global, breaker, proxy residencial)
- [ ] A15 — **decisão do dono** (hero card vs anti-ban) antes de investir no compositor

**Decisões do dono pendentes (§4):** intervalo_seg vs jitter; membership na 1ª falha; canal messages.update; fronteira de escrita das métricas; proxy/egress; hero card.

**Pronto para validação E2E (não-mock, mas não comprovado):** assinatura/transporte Shopee real contra endpoint vivo; formato do `messageId` no Baileys; `key` de react em grupo; campos de receipt; nº de hops do encurtador.

Em resumo: **~13 bloqueadores críticos, quase todos wiring de domínio pronto**, mais ~20 itens alto. O caminho de **disparo rápido** já vai ponta-a-ponta; o caminho de **campanha de produto** e o de **captação por convite** estão estruturalmente completos no domínio mas **desconectados do runtime e da web**. Zerar a §3 (15 pontos de mock/stub/dead-code) + entregar as 4 peças genuinamente faltantes (rampa, reset, puxada de comissão, compositor de imagem) é o que fecha "100% implementado, zero mock".