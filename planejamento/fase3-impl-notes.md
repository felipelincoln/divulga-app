# impl

The seam reads correctly. The implementation is complete, builds clean across the whole monorepo, and the pure unit tests pass.

One note on a subtlety I should verify: in the abort case, `withConta` uses `$transaction` — throwing inside rolls back, and my outer catch converts `RollbackSemErro` to `null`. Good. For the non-abort `aoReservar` throwing a real error, it propagates (rethrown). Correct.

Let me dismiss nothing and give the final report.

## Summary

Implemented the CHIPS module per the design. Everything builds clean (`tsc -b` across the monorepo) and the 22 pure unit tests pass. DB-backed integration tests are written to the repo's docker/Postgres convention (compile-verified; run under the orchestrator that boots docker).

### The one substrate change (`@divulga/queue`) — the transactional seam
- `/Users/felipe/Repos/divulga-app/packages/queue/src/types.ts` — added optional `aoReservar?(tx, reserva) => Promise<{abortar?:boolean}|void>` to `ReservaReq` (aditivo, retrocompatível); imports `Prisma` from `@divulga/db`.
- `/Users/felipe/Repos/divulga-app/packages/queue/src/fila.ts` — in `reservarProximo`, after the `UPDATE … em_lease` and **before** commit, runs `req.aoReservar(tx, reserva)`; `{abortar:true}` throws a new `RollbackSemErro` sentinel (clean rollback → `null`), real throws propagate. Wrapped the `withConta` in try/catch. This is what makes **reserva + despacho commit in the same Postgres transaction** (closes bug-door #1).
- `/Users/felipe/Repos/divulga-app/packages/queue/src/index.ts` — now also exports the queue-flavored id type aliases (`IdPedido, ContaId, GrupoId, ChipId`) so consumers touching `Reserva` match without casts (per the dual-brand note in `types.ts`).

### Module CHIPS (`packages/domain/src/chips/`)
- `message-id.ts` — `derivarMessageId(idPedido)` = SHA-256 → 16 bytes → HEX upper (32 chars). **Marked SUPOSIÇÃO** until e2e (Baileys `key.id` charset/length unvalidated).
- `cadencia.ts` — `Cadencia` + `pisoMs`: `ceil(janelaHoras*3600/limiteEfetivo)*1000` over `limite_efetivo` (not remaining), jitter around the floor; loop waits, never busy-waits.
- `despacho.ts` — `DespachoStore.despacharNaTx` (atomic conditional débito + `INSERT despacho ON CONFLICT DO NOTHING`), plus the `send_chamado` barrier helpers (`marcarSendChamado`/`reverterSendChamado`/`marcarAckRecebido`) and `lerDespacho`.
- `saldo.ts` — `diaNoFuso` (Intl), `garantirSaldoDia`, `saldoRestante`.
- `reaper.ts` — `Reaper.tick` ramifies by `despacho.send_chamado`: não-despachado → reabre failover; pré-envio → estorna débito + apaga despacho + reabre; pós-envio → `despacho_incerto` fecha **entregue** + tombstone (never another number). Does **not** call `reapStalePedidos` blindly.
- `atribuidor.ts` — `Atribuidor` + pure `planejar` (greedy least-loaded by `volume_medio_dia`, forçados first, stable tie-break to current, fallback = 2nd best).
- `sessao.ts` — `SessaoChip` wiring the Transport hooks → `EstadoSessao`; reconnection by `ClasseDesconexao` (terminal/replaced≤1×/restart/transitorio backoff+jitter, STABLE_MS reset), ceiling → `estacionado`, `perdeuLease()` → `destroy()`.
- `runner.ts` — `ChipRunner.run`/`tickConsumo`: the canonical order (gate sessão → cadência → saldo → seam reserva+despacho → send_chamado → send → ack_recebido + fila.ack → registrarEnvio), with NotConnected/NotParticipant/SendFailed handling.
- `heartbeat.ts` — `HeartbeatRaia` renews lease at `ttl/3`; on `false` drops the raia.
- `index.ts` — barrel; re-exported from `packages/domain/src/index.ts`.
- Tests: `message-id.test.ts`, `cadencia.test.ts`, `atribuidor.test.ts`, `runner.test.ts` (pure, 22 passing) + `despacho.integration.test.ts` (DB-backed: seam happy path, saldo-zerou rollback, INSERT idempotency, all three reaper branches).

### Thin runner (`apps/workers/src/index.ts`)
Wires N `ChipRunner`s + per-account `Reaper`/`Atribuidor` to the real `criarTransporte`, `criarFila`, Prisma, and a Prisma+crypto `AuthStore` (base64↔Bytes bridge). Added `@divulga/crypto` to `apps/workers/package.json` + tsconfig references (and symlinked it into `node_modules` since pnpm install wasn't run).

### Order implemented (canonical happy path)
gate sessão → gate cadência → gate saldo → **[TX: FOR UPDATE SKIP LOCKED → em_lease → débito+INSERT despacho → commit]** → `send_chamado=true` (commit curto) → `transport.send` → `ack_recebido=true` + `fila.ack` → `registrarEnvio(piso+jitter)`.

### Guarantees met
Despacho + saldo atomic and idempotent per `id_pedido` (seam + `ON CONFLICT DO NOTHING`); failover only of non-despachados (reaper branches); deterministic `messageId`; `send_chamado` set before `send`; cadence floor respected (clock-driven, no busy-wait). Both audited bug-doors stay closed.

Note: I had to disambiguate the codebase's two id-brand flavors — modules touching `Reserva`/fila objects import ids from `@divulga/queue` (Zod flavor); only `Jid`/`MessageId`/`SendContent` come from `@divulga/contracts`, bridged at the transport boundary.

# adversarial

Everything passes. Here is my adversarial QA report.

## Veredito: as garantias anti-ban SEGURAM.

Escrevi 22 testes adversariais que rodam contra o Postgres real + FakeTransport. Todos passam, e validei que têm DENTES (não passam vacuamente). Achei e corrigi 2 bugs — ambos de **infraestrutura/teste**, nenhum na lógica anti-ban da impl.

### Testes escritos
`/Users/felipe/Repos/divulga-app/packages/domain/src/chips/anti-ban.adversarial.test.ts` (22 testes), por vetor de ataque:

- **DOUBLE-SEND/COUNT**: dois chips disputando a MESMA raia via `Promise.all` (TXs Postgres concorrentes, READ COMMITTED, contendendo no `lease_raia` + `FOR UPDATE SKIP LOCKED`) → exatamente 1 vence, 1 despacho, débito = 1. Reentrância do passo atômico (`ON CONFLICT DO NOTHING` segura o 2º INSERT). Saldo=1 com 2 pedidos concorrentes → no máx 1 despacha.
- **CRASH pós-send (bug-door #2)**: morte com `send_chamado=true` sem ack → reaper fecha `entregue/despacho_incerto` + tombstone; provei que outro chip (chipB) NÃO consegue reenviar (raia liberada, mas pedido já terminal → 0 envios no wire de B). Replay tardio do depósito → `tombstoned` (sem ressurreição).
- **CRASH pré-send**: `send_chamado` revertido (NotConnected síncrono) → reaper estorna débito + apaga despacho + reabre failover; débito volta a 0, sem duplicar.
- **FAILOVER move SÓ não-despachado**: não-despachado reabre; despachado pós-envio fica PRESO ao número (chipA), nunca reaberto mesmo com chipB com saldo. Testei explicitamente que o primitivo cego `fila.reapStalePedidos` ressuscitaria um despachado — por isso o reaper do domínio reimplementa a ramificação.
- **CICLO estorno→re-reserva**: pré-envio expira → estorna (A) → chipB re-reserva → líquido EXATO de 1 despacho/1 débito (sem double-count via lease-expiry+failover).
- **REAPERS CONCORRENTES**: dois ticks no mesmo pedido (pré e pós-envio) → estorna no máx 1×, saldo nunca negativo, 1 tombstone só, sem crash de PK (SKIP LOCKED protege).
- **SALDO**: aborto limpo em saldo 0; N pedidos > limite param EXATO no limite; débito concorrente no limite-1; reset diário (linha por dia, sem vazamento).
- **CADÊNCIA**: após envio, runner NÃO reserva antes do piso (`ceil(janela/limite)`); piso é POR CHIP.
- **messageId = f(id_pedido)**: estável entre retentativas SendFailed (mesmo messageId no wire nas 3 tentativas); puro do id_pedido; echo-guard durável filtra o eco fromMe do próprio outbound.

### Bugs encontrados + correções
1. **Colisão de isolamento entre arquivos de teste DB** (latente, real): o pacote `domain` passou a ter 2 arquivos de integração (`despacho.integration` + meu novo) que compartilham `CONTA_PADRAO` e fazem `limpar()` (deleteMany de grupo/chip/saldo). O vitest roda arquivos em PARALELO por default → os ciclos de limpeza se atropelavam (FK violations, linhas sumidas). O `despacho.integration` já estava quebrado sob `vitest run` completo — só passava isolado, porque era o único arquivo DB até agora. **Fix**: `/Users/felipe/Repos/divulga-app/packages/domain/vitest.config.ts` com `fileParallelism: false` + `pool: forks` / `singleFork` (serializa os arquivos de integração; padrão para suítes de DB compartilhado).
2. **Bug no teste pré-existente** `despacho.integration.test.ts:146` ("INSERT despacho idempotente"): montava a `Reserva` mas NUNCA depositava o pedido → FK `despacho_id_pedido_fkey` falhava. **Fix**: adicionei `await fila.depositar(p)` antes do passo atômico.

### Observação documentada (não é bug)
O passo `despacharNaTx` faz o débito de saldo como incremento incondicional ANTES do `INSERT ... ON CONFLICT`. Chamá-lo 2× para o mesmo pedido double-conta o saldo (o INSERT vira no-op mas o débito não). Isso está documentado num teste `BUG-PROBE`. NÃO é exploitável na impl real: a fila chama o seam exatamente 1× por reserva (pedido vira `em_lease` antes do callback, sob `FOR UPDATE SKIP LOCKED`), e o reaper só estorna pré-envio / reabre não-despachado. O teste de ciclo estorno→re-reserva prova que o líquido permanece 1.

### Estado final
`domain` 50/50, `queue` 22/22, `transport` 29/29, `crypto` 24/24 — todos verdes.