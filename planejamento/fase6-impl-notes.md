# controles

Confirmed: `src/metricas/` is a separate parallel track (untracked, another worktree's work) and its two type errors are not mine. My `controles/` files compile cleanly against the fully-resolved Prisma client and contract types.

I can't execute the integration test here (Prisma client isn't generated and Postgres CLI/docker are off-limits per the constraints), but the suite is written to the package's established integration-test pattern (real Postgres via `DATABASE_URL`, `withConta`, `CONTA_PADRAO`, `beforeEach` cleanup) and typechecks fully.

## Summary

Implemented CONTROLES in `packages/domain/src/controles/` (own barrel — `index.ts` not touched, per the parallel-track rule).

### Files
- `/Users/felipe/Repos/divulga-app/packages/domain/src/controles/ids.ts` — `derivarForcadoSeq(idempotencyKey)` = `sha256("divulga:forcado:"+key)[:32]`; `idPedidoForcado(...)` mirrors `idPedidoCampanha` with the `forcadoSeq` suffix appended → distinct id from the normal pedido.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/controles/forcar.ts` — `forcar(deps, entrada)`.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/controles/reverter.ts` — `reverter(deps, contaId, batchId)` + `revogarAoConfirmar(deps, contaId, idPedido)`.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/controles/index.ts` — module barrel (wire into `src/index.ts` yourself).
- `/Users/felipe/Repos/divulga-app/packages/domain/src/controles/controles.integration.test.ts` — vitest, real Postgres.

### FORCAR — API: `forcar(deps, ForcarEntrada) → {resultado:"forcado", idPedido, forcadoSeq, jaExistia} | {resultado:"bloqueado", motivo:"original_em_voo"}`
In one TX per (produto×grupo): idempotency-check on `acao_forcar` (returns same id, `jaExistia:true` on double-click); block if the ORIGINAL reserva (`forcado_seq=''`) points at a non-terminal (`pendente`) pedido; insert own `reserva_cooldown` with the discriminator (ON CONFLICT DO NOTHING); write `pedido`+`outbox` (relay deposits to fila); record `acao_forcar` (unique `(conta, idempotency_key)` = durable idempotency barrier). The forced pedido's id is distinct from the normal one. Caller resolves/montas the post — controles only acts. Disparo rápido has no cooldown to bypass, so there is no força path for it.

### REVERTER — API: `reverter(deps, contaId, batchId) → {batchId, relatorio[], idempotente}`
Idempotent by `batch_id` via unique `lote_reverter`: if a lote exists, returns the stored report, no re-execution. Otherwise: `Fila.cancelar(batch_id)` for still-pending (CAS→`nao_entregue`+tombstone); for despachos joined by `batch_id`, classifies each — `ack_recebido` → `Transport.revoke(jid, messageId)` (ok→`revogado`, throw→`fora_da_janela`, no transport/jid→`nao_acionavel`); `send_chamado && !ack` (despacho_incerto) → `revogacao_pendente` (revoke data embedded in the report item — no new table needed). `revogarAoConfirmar` is the ack-time hook: scans lotes for a pending item, fires the revoke, rewrites the item; calling again is a no-op. The report distinguishes `fora_da_janela` from `nao_acionavel`.

### Test coverage (4 required cases + extras)
Forçar generates a distinct id and writes reserva-forçada/pedido/outbox/auditoria; double-click doesn't double (1 pedido, 1 auditoria, reused id); forçar blocked on non-terminal original; forçar allowed when original is terminal. Reverter cancels pending (tombstone) + revokes sent, idempotent 2x (same report, no second revoke, single lote); revoke-on-confirm (in-flight→pending→revoked on ack, then no-op); best-effort `fora_da_janela` and `nao_acionavel`.

### Verification done
Full `tsc --noEmit` on the domain package: my files produce zero errors and the Prisma compound-key names are confirmed correct (verified by injecting a typo and seeing it caught). I could not run the vitest suite — the Prisma client isn't generated and Postgres/docker are off-limits per the brief; run `pnpm --filter @divulga/domain test` once the DB is up. Note: two pre-existing type errors in `src/metricas/` belong to another parallel track, not this work.

# redirector

Not a git repo at that level (the env said so). Root barrel untouched (0 references to redirect). Everything is in place.

## Resumo

Implementei o REDIRECTOR (clique/captação) em duas camadas: lógica pura testável no domínio + borda Fastify stateless.

### Lógica de clique (pura, sem servidor/Prisma) — `packages/domain/src/redirect/`
- **`token.ts`** — `tokenWrapper()` / `verificarToken()`. HMAC-SHA256 de `(conta_id, batch_id, grupo_id)` sob segredo de servidor, truncado a 128 bits, comparação em tempo constante (`timingSafeEqual`). É o que impede forja do par no caminho.
- **`tipos.ts`** — portas (`WrapperPort`, `CliquePort`, `ConvitePort`) injetadas nos handlers, mais o tipo `Resultado` (`redirect` | `espera` | `nao_encontrado`). Permite testar tudo com fakes em memória.
- **`clique.ts`** — `registrarCliqueProduto()` (valida token → resolve wrapper → grava `clique_evento` append-only → 302 pro `destino`) e `registrarCliqueConvite()` (resolve link → escolhe convite do grupo → grava `convite_clique_evento` → 302; sem grupo elegível → evento `sem_grupo_elegivel=true` + 302 página de espera).
- **`wrapper-repo.ts`** — `obterOuCriarWrapper()`: get-or-create idempotente por `(batch_id, grupo_id)` (UNIQUE do schema), devolve a URL curta assinada `/r/:batch/:grupo/:token`. `destino` é o link real (genérico ou afiliado), nunca o originUrl.
- **`index.ts`** — barrel próprio do subdiretório (não toquei `src/index.ts` raiz).

### Borda HTTP — `apps/redirector/src/` (Fastify, fora do tRPC, stateless)
- **`server.ts`** — rotas `GET /r/:batch_id/:grupo_id/:token`, `GET /c/:convite_link/:origem` (+ variante sem origem) e `/health`. Hasheia ua/ip com sal (pseudônimo, LGPD), traduz `Resultado` em 302 (`cache-control: no-store`) ou 404. `createServer()` é importável sem subir a porta.
- **`adapters.ts`** — implementa as portas contra `@divulga/db`: leitura de resolução crua (slug global, sem segredo); gravação dos eventos dentro de `withConta(conta_resolvida)` respeitando RLS; create puro (append-only, nunca upsert).
- **`index.ts`** — bootstrap (só sobe a porta quando executado direto).

### Wiring
- `packages/domain/package.json`: adicionei subpath export `./redirect` (sem mexer no barrel raiz).
- `apps/redirector/package.json` + `tsconfig.json`: dep e reference a `@divulga/domain`.

### Testes (20, todos passando) — `clique.test.ts` (16) + `wrapper-repo.test.ts` (4)
Chamam os handlers direto com fakes em memória, sem subir servidor nem Postgres. Cobrem: clique de produto grava 1 evento + 302 pro destino; token inválido/forjado → 404 sem gravar; token de outro par (troca de grupo) → 404; par sem wrapper → 404; **append-only (2 cliques = 2 eventos)** pra produto e convite; ua/ip ausentes → null; convite redirect com origem sobrescrevendo a label; sem grupo elegível → espera; link inexistente → 404; e o token (determinístico, varia por par/conta/segredo, timing-safe contra lixo/hex inválido). `obterOuCriarWrapper`: cria/assina URL, não recria no 2º get (mesmo id/destino), pares distintos → wrappers distintos.

Verificações: typecheck strict limpo na lógica de domínio; `vitest run` 20/20. Não rodei install/generate/docker — o teste de integração dos adapters dependeria do Prisma client gerado.

### Notas
- **ua/ip hash**: os hashes fluem por todas as camadas (port + borda), mas o schema atual de `clique_evento` não tem colunas `ua_hash`/`ip_hash` (o modelo é mínimo: `batch_id, grupo_id, ts, tipo`). O adapter sinaliza isso em comentário em vez de descartar calado — se quiser persistir, é só adicionar as colunas e mapear no `cliqueAdapter.gravarProduto`.
- A escolha de "melhor grupo" no convite é minimalista (maior `espaco_estimado` com invite cache válido); a reserva otimista por clique concorrente é do roteador-de-convite, fora deste track.

# metricas

Done. Implemented the MÉTRICAS module (read-only report layer + commission reconciliation) in `packages/domain/src/metricas/`, all green.

## Arquivos entregues
- `/Users/felipe/Repos/divulga-app/packages/domain/src/metricas/tipos.ts` — tipos rotulados: `Rotulado<T>` carrega `valor` + `fonte_confiabilidade ∈ {firme,defasada,piso}` + `janela`; tipos de `VisaoGeral`, `RelatorioPorCampanha/PorGrupo`, `Funil`, `RelatorioLeitores`, `RelatorioCaptacao`, todos com `nao_atribuido`.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/metricas/reconciliacao.ts` — `reconciliarComissao` (upsert idempotente por `conversionId`), `registrarComissaoForaPlataforma`, `parseUtmContent`.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/metricas/consultas.ts` — `visaoGeral`, `porCampanha`, `porGrupo`, `funil`, `leitores`, `captacao` (read-only, `withConta`/RLS).
- `/Users/felipe/Repos/divulga-app/packages/domain/src/metricas/index.ts` — barrel próprio do módulo (NÃO toquei `src/index.ts` — você fia o barrel raiz).
- `/Users/felipe/Repos/divulga-app/packages/domain/src/metricas/metricas.integration.test.ts` — 19 testes vitest contra Postgres real.

## API pública
- **Consultas** (cada resultado rotulado + janela `[desde, ate)` + `nao_atribuido`): `visaoGeral`, `porCampanha`, `porGrupo(campanhaId)`, `funil(campanhaId)`, `leitores({campanhaId?})`, `captacao`.
- **Reconciliação**: `reconciliarComissao(contaId, {desde, ate, conversions}, {campanhaIdResolver?, onAnomalia?})` → `{atribuidas, nao_atribuidas, canceladas, anomalias_atribuicao}`; `registrarComissaoForaPlataforma(contaId, janela, totalValidatedReport)` → `{atribuido_nossas, resto_fora}`; `parseUtmContent`.

## Decisões de modelagem (rótulos)
- **Clique = FIRME** (de `clique_evento` tipo=produto, tempo real). Casa por `(batch_id, grupo_id)`; clique cujo par não tem nenhum `pedido` = **órfão → `nao_atribuido`** (contabilizado, nunca descartado).
- **Comissão = DEFASADA** (de `comissao`, estado≠cancelada). Estimada = soma `receita_ao_vivo`; confirmada = soma `receita_validada`.
- **Recibo = PISO** (LIDs distintos de `recibo_leitura`; "≥N leram", nunca taxa). Filtro por campanha casa por **messageId→envio** via `despacho.batch_id` (nunca LID→envio).
- **Entregas/envio do funil** vêm do **producer** (`pedido` estado=entregue, que conhece batch×grupo), não da fila.
- **Funil**: `sem_afiliado` = conta sem `chave_shopee_conta` estado=`ativa` → o zero na comissão é ausência de afiliado. **grupo_morto** = entregou mas clique=0 (detecção pelo clique).

## Reconciliação de comissão
- Idempotente por `conversionId`: receita ao-vivo **substituída** (não somada); ao_vivo→validada quando `receitaValidada` aparece.
- Atribuição por grupo: `parseUtmContent` faz `split('-')` posicional (subId1=campanha, subId2=grupo); subId2→`grupo_id` via `subid_mapa` (`lerSubidMapa` de @divulga/shopee, append-only). subId1→campanha_id via `campanhaIdResolver` (default identidade).
- Par `(campanha,grupo)` **imutável** após 1ª atribuição: subId divergente entre puxadas = anomalia (loga, não re-atribui).
- Sumiço na janela re-puxada → `cancelada` (não soma). utmContent sem parse / subId2 sem mapa → `nao_atribuidas` (balde fora-da-plataforma).
- O formato exato do `utmContent` está marcado `// VALIDAR-E2E` em `reconciliacao.ts` (`parseUtmContent`).

## Cobertura dos testes (19, todos passando contra Postgres real)
Rótulo correto por métrica (firme/defasada/piso); comissão idempotente por conversionId (substitui ≠ soma) + estimada→confirmada; atribuição por grupo via subIds; não-atribuído (clique órfão + conversion sem subId); janela respeitada (fora não conta); sumiço→cancelada não soma; fora-da-plataforma (X de Y); grupo morto; funil sem/com afiliado; leitores PISO + ranking + filtro por messageId; captação por link/origem + sem-grupo-elegível; `parseUtmContent` (puro).

Nota: `npx vitest run` no pacote inteiro mostra **1 falha pré-existente** em `src/roteador/roteador.integration.test.ts` (outro track) — uma race de reserva otimista que falha **isolada também**, independente do meu código. As 19 da métrica passam limpas; typecheck do pacote limpo. Não rodei `pnpm install`/`docker`; o `dist/metricas` foi gerado por um build de verificação (mesmo padrão dos outros pacotes).

# roteador

The package barrel is untouched (no roteador export added) — as instructed, you'll wire the barrel later. My module has its own `roteador/index.ts`.

## Resumo

Implementei o **ROTEADOR DE CONVITE** em `packages/domain/src/roteador/` (não toquei `packages/domain/src/index.ts`). Arquivos criados:

- **`tipos.ts`** — tipos públicos: `ConviteLinkView`, `CriarConviteLinkInput`, `DesfechoRoteamento` (`roteado | sem_grupo | link_invalido`), o port `LeitorConviteTransporte` (`lerInviteCode`/`lerContagemMembros` — fakeável), `LIMITE_MEMBROS_PADRAO=1024`, `urlConvite()`.
- **`crud.ts`** — `ConviteLinkStore`: CRUD de links **ilimitados**, cada um com seu **subconjunto de grupos** (N:N `convite_link_grupo`). `criar`, `obter`, `listar`, `atualizar`, `definirGrupos` (substitui o conjunto preservando `espaco_estimado` dos mantidos), `habilitar`/`desabilitar`/`arquivar` (tombstone lógico, nunca hard-delete). Tudo sob `withConta` (RLS).
- **`roteador.ts`** — `Roteador.rotear(conta, linkId, origemLabel?)`: valida link ativo, escolhe o melhor grupo (menos cheio) com **reserva otimista atômica**, lê o invite code (cache TTL ou via transporte), registra o clique em `convite_clique_evento`, e em falha de invite re-rota pro próximo. Também expõe `reconciliarEspaco()` (fora do hot-path do clique) que reseeda `espaco_estimado = limite - membros` a partir do snapshot fresco de membros.
- **`index.ts`** — barrel próprio do módulo.
- **`roteador.integration.test.ts`** — 19 testes vitest contra Postgres real.

### Decisões de design relevantes
- **Reserva otimista** = `espaco_estimado` por (link,grupo). A escolha+decremento é feita em 2 statements na MESMA transação: `SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1` (trava o melhor candidato livre) seguido de `UPDATE ... decrement`. **Importante:** embutir o `SELECT FOR UPDATE SKIP LOCKED` no `FROM` de um `UPDATE` causava uma corrida onde o `SKIP LOCKED` "pulava pra vazio" e devolvia `sem_grupo` mesmo havendo grupo com espaço (reproduzi ~50% de falha no SQL puro). Separar em 2 statements eliminou a flakiness — verificado estável em 6+ execuções.
- **Reconciliação fora do clique:** tirei o reseed do caminho do clique porque, sendo um `UPDATE` não-transacional-com-a-reserva, re-inflava o espaço por baixo de uma reserva concorrente e furava o limite. Agora o clique só faz o decremento atômico guardado (`espaco_estimado > 0`); `reconciliarEspaco` é chamada pelo worker que relê membership (respeita TTL: snapshot fresco vira verdade, velho é preservado).
- **Colunas são `text`** (não `uuid`) no banco — os casts no raw SQL usam `::text`/`::text[]`.

### Cobertura (19 testes, todos passando)
CRUD (link com subconjunto; links ilimitados; `definirGrupos` preservando espaço; habilitar/desabilitar/arquivar sem hard-delete) · melhor-grupo = menos cheio · link inválido/desabilitado · propagação de `origemLabel` · **reserva otimista não estoura sob 2 cliques concorrentes** (1 vaga → 1 roteado + 1 sem_grupo) · **distribuição concorrente** (2 grupos/1 vaga → 1 em cada) · grupo cheio pulado · grupo sem chip admin re-rota e devolve espaço (marca cache inválido) · todos cheios → sem_grupo registrado · membership cheio/inelegível ignorado · cache de invite (fresco não relê / TTL expirado relê / `valido=false` força re-busca) · `reconciliarEspaco` (fresco aplica, velho preserva, idempotente).

Suite completa do `@divulga/domain`: **221/221 testes passando**, estável em execuções repetidas. Typecheck limpo.

API pública (via `roteador/index.ts`): `ConviteLinkStore`, `Roteador`, `LeitorConviteTransporte`, `DesfechoRoteamento`, `ConviteLinkView`, `CriarConviteLinkInput`, `urlConvite`, `LIMITE_MEMBROS_PADRAO`.

(Nota: durante a depuração inicial, runs que crasharam deixaram resíduo de FK no Postgres compartilhado que fez a suite `metricas` — de outro track — falhar transitoriamente; após adicionar limpeza de `subid_mapa`/`chip_grupo` no `limpar()` do meu teste, a suite inteira voltou verde. Não alterei nenhum arquivo fora de `roteador/`.)