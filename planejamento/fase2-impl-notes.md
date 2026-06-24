# Fase 2 — notas de impl

## packages/queue

All references to Redis/BullMQ are only in explanatory comments (no code/deps). 22/22 tests pass. Implementation complete.

## Resumo

Implementei `packages/queue` como fila Postgres `SELECT ... FOR UPDATE SKIP LOCKED` (revertendo BullMQ, conforme o DESIGN). Removi `bullmq`/`ioredis` do `package.json` e adicionei `@divulga/db`. Tudo importa tipos de `@divulga/contracts` e persiste via `withConta` (RLS por `conta_id`).

### Arquivos escritos
- `/Users/felipe/Repos/divulga-app/packages/queue/src/types.ts` — superfície pública (`Fila`, `DepositoResultado`, `CancelResultado`, `ReservaReq`, `Reserva`, `LeaseRaia`, `TerminalListener`).
- `/Users/felipe/Repos/divulga-app/packages/queue/src/fila.ts` — `criarFila({ db, now? })` + `FilaImpl` (toda a lógica + helpers de gating/lease).
- `/Users/felipe/Repos/divulga-app/packages/queue/src/index.ts` — re-exporta `criarFila` e os tipos.
- `/Users/felipe/Repos/divulga-app/packages/queue/src/test-helpers.ts` — fixtures (conta/grupo/chip), `novoPedido`, `limpar`.
- `/Users/felipe/Repos/divulga-app/packages/queue/src/fila.test.ts` — 22 testes vitest (Postgres real).
- `package.json` e `tsconfig.json` atualizados (deps, referência a `../db`, exclusão de testes do build).

### API exportada
`criarFila({ db: PrismaClient, now?: () => Date }) => Fila` com: `depositar` · `cancelar(conta_id, alvo)` · `reservarProximo(req)` · `ack`/`nack(conta_id, …)` · `adquirirLeaseRaia`/`renovarLeaseRaia`/`liberarLeaseRaia` · `reapStaleLeases` · `reapStalePedidos` · `tickGating` · `onTerminal(cb)`.

### Cobertura dos testes (22, todos passando)
- Depósito idempotente (mesmo `id_pedido` → `duplicado`, sem duplicar linha).
- Tombstone bloqueia re-depósito de cancelado (`tombstoned`, não ressuscita).
- `reservarProximo` exclusivo por raia (2 consumidores nunca pegam a mesma raia via `lease_raia`).
- FIFO-entre-elegíveis por `depositado_em`; disparo rápido **não fura** campanha mais antiga.
- Delay/`disponivel_em` respeitado (aguardando_janela não puxado antes da hora; `tickGating` promove).
- `ack` remove (entregue + tombstone + feedback); `nack` terminal sinaliza `nao_entregue` + motivo; ambos idempotentes.
- Cancelamento CAS por `id_pedido` e lote por `batch_id`; corrida cancel-vs-consumo → `ignorados`.
- Ciclo de lease de raia: heartbeat por epoch, roubo só de lease expirado (epoch++), reapers de lease e de pedido.
- `tickGating` com espaçamento global por `rate_key` (no máx. 1 por chave por tick).

### Decisões/achados técnicos
- **Brands**: `@divulga/contracts` expõe dois sabores de id branded — os tipos manuais (`IdPedido = string & {__brand}`) e os Zod-inferidos que os objetos (`Pedido`/`ChipAck`/`FeedbackTerminal`) realmente carregam. Para um único sabor consistente, `types.ts` deriva os ids dos campos desses objetos (`Pedido["id_pedido"]` etc.). Tests/helpers importam ids de `./types.js`.
- **RLS**: o usuário `divulga` do docker é superuser com `rolbypassrls=t`, então RLS não é forçada nessa conexão — mas todo filtro por `conta_id` é explícito no código (raw SQL e Prisma `where`), então a correção não depende disso.
- **Postgres**: `DISTINCT ON` + `FOR UPDATE` é proibido na mesma query — `tickGating` usa CTE `travados` (lock SKIP LOCKED, sem DISTINCT) → `eleitos` (DISTINCT ON sobre os travados) → UPDATE.
- O `lease_id` do pedido é gravado em `terminal_motivo` enquanto `em_lease` (reusado depois para o motivo terminal); o lease de pedido usa `disponivel_em` como expiração.
- Sem mudança de schema (as tabelas já existiam).

Nota: criei manualmente o symlink `packages/queue/node_modules/@divulga/db` só para verificar local (o `@divulga/db` foi recém-adicionado às deps); o `pnpm install` do orquestrador o recria corretamente.

## packages/transport

All green: 29 tests pass, typecheck clean (exit 0), build emits the `prisma` subpath artifacts. The implementation is complete.

`packages/transport` está implementado conforme o DESIGN, com typecheck limpo (exit 0), build OK e 29 testes vitest passando.

## Arquivos (todos absolutos)
- `/Users/felipe/Repos/divulga-app/packages/transport/src/index.ts` — superfície pública (substituiu o stub).
- `/Users/felipe/Repos/divulga-app/packages/transport/src/factory.ts` — `criarTransporte(deps)`.
- `/Users/felipe/Repos/divulga-app/packages/transport/src/fake.ts` — `FakeTransport` completo.
- `/Users/felipe/Repos/divulga-app/packages/transport/src/baileys.ts` — stub `BaileysTransport` (lança "não implementado ainda (Fase 9)").
- `/Users/felipe/Repos/divulga-app/packages/transport/src/echo-guard.ts` — `EchoGuard` + `OutboundStore` + `InMemoryOutboundStore` (sem dependência de DB).
- `/Users/felipe/Repos/divulga-app/packages/transport/src/echo-guard-prisma.ts` — `prismaEchoStore` sobre `chip_outbound_durable` de `@divulga/db` (isolado num subpath).
- `/Users/felipe/Repos/divulga-app/packages/transport/src/fake.test.ts`, `echo-guard.test.ts` — testes.
- Atualizados: `package.json` (dep `@divulga/db`, subpath export `./prisma`), `tsconfig.json` (ref a `../db`).

## API entregue
- `criarTransporte(deps): TransporteEtiquetado` — escolhe `fake|baileys` por `deps.kind ?? process.env.TRANSPORT ?? "fake"`; exige `fakeConfig` quando fake; rejeita valor inválido.
- A interface `Transport` de `@divulga/contracts` é honrada por ambas as impls e re-exportada por conveniência (junto com `AuthStore`, `TransportConfig`).
- `FakeTransport`: handshake `connect → onQr (se qr_antes_de_abrir) → onOpen → onGroups`; respeita `leaseGuard` (sem lease, não abre); `send` retorna `SendAck` com `message_id` determinístico (idempotente no reenvio), registra no echo-guard **antes** do wire, simula `send_falha` (`sempre`/`n_vezes`, sem ack/sem echo-guard), `ban_apos_n_envios` → `onLoggedOut(terminal)` + sends passam a recusar `NotConnected`, `latencia_ack_ms`; drivers `simularInbound` (com `{fromMe}` filtrado pelo echo-guard), `simularReceipts`, `simularQueda(classe)`; `react/revoke/logout/destroy` como no-ops registráveis em `chamadas`.
- Echo-guard durável: `criarEchoGuard(store)` → `registrar`/`ehNosso`; `InMemoryOutboundStore` (atalho/teste) e `prismaEchoStore({db, contaId})` (upsert idempotente no PK `[chip_id, message_id]` sob `withConta`, exposto via `@divulga/transport/prisma`).

## Cobertura dos testes (29)
- Factory: seleção fake; `fakeConfig` obrigatória; baileys stub cumpre interface mas rejeita; `TRANSPORT` inválido.
- Handshake: `onOpen`/`onGroups`; ordem `qr→open→groups`; sem lease não abre; unsubscribe.
- Send: ack determinístico; reenvio idempotente; registra no guard antes do ack; `NotConnected` sem connect; `send_falha` sempre/n_vezes (sem registrar no guard); `latencia_ack_ms` (fake timers).
- Ban/queda: `ban_apos_n_envios` dispara `onLoggedOut(terminal)` e recusa sends; `simularQueda` transitória e terminal.
- Echo-guard: barra o próprio eco `fromMe`, deixa passar `fromMe` de id de terceiro; **sobrevive a "restart"** (store durável compartilhado entre instâncias barra o eco que chega após o restart); unit tests de escopo por chip/messageId e idempotência.

## Notas
- Decisão de design: `prismaEchoStore` foi separado em `echo-guard-prisma.ts` (subpath `@divulga/transport/prisma`) para que o núcleo do transporte e o `FakeTransport` permaneçam testáveis sem Postgres; o index principal não arrasta `@divulga/db`.
- Os contratos têm dois "flavors" de brand (manual em `Jid`/`MessageId` de `ids.ts` vs. Zod-inferido nos tipos de evento via `z.infer`), estruturalmente disjuntos. Pontes `as unknown as` foram aplicadas nas fronteiras (e helpers `jid()`/`msg()` nos testes). Não alterei `@divulga/contracts`, mas vale considerar unificar os brands lá depois.
- Tive de criar o symlink `packages/transport/node_modules/@divulga/db -> ../../../db` manualmente (o `pnpm install` da transport precede a adição da dep); `packages/queue` já tinha esse mesmo link. Um `pnpm install` futuro o recria.