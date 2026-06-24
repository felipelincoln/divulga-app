# impl

Everything compiles and all tests pass. Let me do a final review of the disparo "double-click no-op" — the test confirmed `aceitos` goes from 2 to 0 on replay, validating idempotency. 

Let me verify one design-critical detail I should double-check: the relay deposits and the pre-seeded `elegivel`/`aguardando_janela` is consistent with what `depositar`'s tombstone-check expects (a cancelled pedido shouldn't be re-deposited). That path is covered by the fila's tombstone logic and my relay marks entregue regardless — already validated by the relay test's "re-run is no-op". 

The implementation is complete and verified. Here's my report.

## Done — PRODUCERS layer implemented, typechecked, and tested green against live Postgres

### Files written (`packages/domain/src/producers/`)
- **`ids.ts`** — `idPedidoCampanha` (hash `campanha|conta|produto|grupo|ciclo`), `idPedidoDisparo` (hash `rapido|conta|disparo_id|grupo`), `cicloCooldown` (`floor(agora/duração)`). SHA-256 hex, NUL-separated.
- **`tipos.ts`** — `PipelineDeps`, `CampanhaSnapshot`, `ProcessarLink*`, `DisparoRapidoEntrada`, `InboundMsg`.
- **`pipeline.ts`** (§1) — `processarLink`: resolve (cache-first, 3 desfechos) → fan-out por grupo numa única `withConta` TX: **reserva atômica** (`INSERT … ON CONFLICT DO NOTHING`) → `montarPost` → `pedido` + `outbox` na mesma TX. Também exporta `pedidoRow` (gating inicial semeado aqui).
- **`link-status.ts`** (§2) — `abrirLinkStatus`, `fecharLinkStatusFanout`, `transicaoFanout`. Reação **monotônica** via CAS `WHERE reacao_aplicada = 'ampulheta'`.
- **`disparo.ts`** (§3) — `dispararRapido`: passagem-livre (sem reserva/política), `rate_key` disjunto `rapido:<id>`, idempotente por `disparoId`.
- **`relay.ts`** (§4) — `drenarOutbox` (claim `FOR UPDATE SKIP LOCKED` → `depositar` → marca entregue) + `iniciarRelay`. At-least-once, exactly-once efetivo.
- **`ingestao.ts`** (§5) — `onInbound`: echo-guard → extrai link → dedup durável cross-chip (`ingestao_dedup ON CONFLICT DO NOTHING`) → pipeline → reação → marca `entregue_campanha`. + `extrairLinkShopee`.
- **`index.ts`** — reexporta tudo; ligado em `packages/domain/src/index.ts`.

Tests: `ids.test.ts`, `logica.test.ts` (puros), `producers.integration.test.ts` (caminhos felizes + invariantes, FakeShopeeClient).

### Thin runners (fiação, lógica fica no domain)
- `apps/workers/src/index.ts` — `iniciarRelayOutbox` (drena outbox→fila por tick), arrancado no `main()`.
- `apps/api/src/acionar.ts` — `carregarCampanhaSnapshot` + `acionarColagem` + `acionarDisparoRapido`. Added `@divulga/shopee` to api's package.json + tsconfig references.

### API (ordem das operações)
- **Campanha (colagem/ingestão):** resolver → (por grupo) reserva ON CONFLICT → montarPost → pedido+outbox (1 TX/grupo) → fechar reação. Relay drena depois.
- **Disparo rápido:** validar → `disparo` (skipDuplicates) → (por grupo) disparoGrupo+pedido+outbox, sem reserva.
- **Relay:** claim SKIP LOCKED → `fila.depositar` → marcar `entregue_a_fila`.

### Two real bugs caught by running against live Postgres (both fixed)
1. **`::uuid` casts were wrong** — all id columns are Prisma `String` = Postgres `text`, not `uuid` (only `vencedor_key`/`key` are real `jsonb`). Removed the uuid casts in reserva/relay/link-status/ingestao raw SQL.
2. **Gating never applied** — because the FK `outbox.id_pedido → pedido.id_pedido` forces the producer to pre-insert the `pedido`, the relay's `depositar` sees it as `duplicado` and skips `gatingInicial`. Fixed by seeding `sub_estado` in `pedidoRow`: `elegivel` when no `politica_disparo` (passagem-livre), else `aguardando_janela` with `disponivel_em = agora` (fila's `tickGating` owns the fine promotion).

### Verification
- `tsc --noEmit`: domain, apps/api, apps/workers all exit 0.
- Full domain vitest: **133 passed (13 files)**, including the **26 new producer tests** running against the live `divulga-postgres` container. No existing test regressed.

Note: I did not run `pnpm install` or touch docker (per instructions); I added `@divulga/shopee` to `apps/api/package.json` as a `workspace:*` dep + tsconfig reference, so a `pnpm install` will be needed before building `apps/api` in CI.

# adversarial

Typecheck clean. Let me verify the COOLDOWN concurrency test is genuinely exercising contention (not accidentally serialized) by confirming the assertion `[0,1]` would catch a double-reserve. The test asserts exactly one winner across concurrent runs — if the ON CONFLICT guard were broken, both would insert and we'd get `[1,1]` and 2 pedidos, failing the test. That's a real adversarial check. Done.

---

## Veredito

**APROVADO.** Os producers resistiram a todos os ataques adversariais. 23 testes novos, todos verdes; suíte completa do pacote em 156/156; `tsc --noEmit` limpo. Nenhum bug real encontrado — nenhuma correção de produção necessária.

### Arquivos escritos
- `/Users/felipe/Repos/divulga-app/packages/domain/src/producers/_adversarial-harness.ts` — fixtures/helpers compartilhados (conta, grupo, snapshot de campanha, `limpar`, relógio injetável mutável `clockBox`).
- `/Users/felipe/Repos/divulga-app/packages/domain/src/producers/campanha.adversarial.test.ts` — 8 testes.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/producers/disparo.adversarial.test.ts` — 4 testes.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/producers/ingestao.adversarial.test.ts` — 7 testes.
- `/Users/felipe/Repos/divulga-app/packages/domain/src/producers/relay.adversarial.test.ts` — 4 testes.

Nota sobre localização: a impl de campanha vive em `producers/pipeline.ts` (não há diretório `campanha/`); os producers todos estão em `src/producers/`, então coloquei os `*.adversarial.test.ts` ali, ao lado da impl, para os imports relativos resolverem e o vitest descobri-los.

### Cobertura adversarial (o que cada ataque tenta quebrar)
- **COOLDOWN double-reserve:** 2 e 8 `processarLink` CONCORRENTES (`Promise.all` → transações distintas no pool) do mesmo produto×grupo×ciclo → afirma EXATAMENTE 1 reserva, 1 pedido, 1 outbox; soma dos `gruposDisparados` = 1. Ciclo+1 (relógio avança `cooldownDuracaoMs`) → reserva DE NOVO (2 reservas, 2 pedidos — prova que não é descarte). 2 grupos → 2 reservas independentes.
- **id_pedido determinístico:** reprocessar 3× no mesmo ciclo → 1 pedido, id idêntico ao `idPedidoCampanha(...)` calculado à parte; ciclos distintos → ids distintos.
- **DISPARO_ID idempotente:** replay sequencial (3×) e CONCORRENTE (5×, double-submit) → soma de `aceitos` = 2, 1 linha `disparo`, ids batem com `idPedidoDisparo`; disparo_id novo sai de novo; passagem-livre confirmada (`subEstado='elegivel'`, sem `politicaDisparo`, `rate_key` prefixo `rapido:`, zero reservas).
- **DEDUP ingestão:** 2 e 6 chips CONCORRENTES na mesma `grupo_entrada×messageId` → exatamente 1 `processado`, resto `ignorado_duplicado`, 1 link_status, 1 pedido. messageId diferente roda de novo (e o 2º link cai no dedup de cooldown → ainda 1 pedido, 2 status).
- **REAÇÃO monotônica:** ⌛→✅ fixa uma vez; tentativa de regredir a ❌ retorna `null` e mantém ✅ (guarda CAS); `erro_transitorio` mantém ⌛ e permite fixar ✅ depois; link inválido real via `onInbound` → ❌; `transicaoFanout` pura cobre os 4 desfechos.
- **RELAY at-least-once:** drenar 2× é no-op na 2ª volta; CRASH simulado (Fila instrumentada que deposita e DEPOIS lança antes do relay marcar a outbox) → outbox fica `false`, re-drenar re-deposita como `duplicado` → 1 pedido só (exactly-once efetivo). Tombstone: pedido cancelado → `depositar` retorna `tombstoned`, pedido NÃO ressuscita (segue `nao_entregue`/`subEstado=null`), outbox marcada entregue.

### Ajuste de design de teste (não é bug de produto)
A versão inicial do teste de tombstone deletava a linha `pedido` para "provar" não-ressurreição, mas a FK `outbox_id_pedido_fkey` impede o delete enquanto a outbox existe. Reescrevi a asserção para o invariante correto e mais forte: após o cancel o pedido fica terminal (`nao_entregue`), e pós-drain o `depositar` tombstoned NÃO o reverte a `pendente`/`elegivel`. Esse comportamento de FK, aliás, é uma garantia extra do schema (a outbox não pode apontar para um pedido inexistente).